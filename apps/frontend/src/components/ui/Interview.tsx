import BACKEND_URL from "@/lib/config";
import axios from "axios";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { AlertTriangle, Bot, Loader2, PhoneOff, User } from "lucide-react";
import { Button } from "./button";
import { VoiceOrb } from "./VoiceOrb";
import { getInterviewToken, tokenHash } from "@/lib/interviewToken";

class SessionStartError extends Error {
    constructor(public status: number) {
        super(`Session start failed (${status})`);
    }
}

function sessionErrorMessage(status: number): string {
    if (status === 401) return "This interview link is missing, invalid or has expired. Please start a new interview.";
    if (status === 403) return "Consent for this interview was not recorded, so it can't start. Please start a new interview and accept the notice.";
    if (status === 404) return "We couldn't find this interview. Please start a new one.";
    if (status === 409) return "This interview has already ended.";
    if (status === 429) return "This interview was just started or has been restarted too many times. Please wait a few seconds and try again, or start a new interview.";
    if (status === 504) return "The interview service timed out. Please try again.";
    return "We couldn't start the interview. Please try again in a moment.";
}

type Status = "connecting" | "live" | "ending" | "error";

/** Attaches an analyser to a stream and returns a getter for its current 0..1 volume level. */
function createLevelMeter(ctx: AudioContext, stream: MediaStream) {
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.8;
    source.connect(analyser);
    const data = new Uint8Array(analyser.fftSize);

    return () => {
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) {
            const v = (data[i]! - 128) / 128;
            sum += v * v;
        }
        const rms = Math.sqrt(sum / data.length);
        // Boost and clamp so normal speech fills most of the range.
        return Math.min(1, rms * 3.2);
    };
}

export function Interview() {
    const { interviewId } = useParams();
    const navigate = useNavigate();

    const [status, setStatus] = useState<Status>("connecting");
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [aiLevel, setAiLevel] = useState(0);
    const [userLevel, setUserLevel] = useState(0);

    // Resources we need to tear down on exit.
    const pcRef = useRef<RTCPeerConnection | null>(null);
    const userStreamRef = useRef<MediaStream | null>(null);
    const audioCtxRef = useRef<AudioContext | null>(null);
    const rafRef = useRef<number | null>(null);

    useEffect(() => {
        let cancelled = false;

        (async () => {
          try {
            const pc = new RTCPeerConnection();
            pcRef.current = pc;
            // stores connection object in react reference sop other functions can us ei t
            // The server hangs up the call if it can't configure the interviewer,
            // and the connection can drop mid-interview: surface it, don't hang silently.
            pc.onconnectionstatechange = () => {
                if (cancelled) return;
                if (pc.connectionState === "failed" || pc.connectionState === "closed") {
                    cleanup();//eleases the connection and related resources.
                    setErrorMessage("The interview connection was lost. Please start again.");
                    setStatus("error");
                }
            };

            const audioCtx = new AudioContext();//It gives your application tools to analyze or process audio.
            audioCtxRef.current = audioCtx;//store a reference to it
            let aiMeter: (() => number) | null = null;
            let userMeter: (() => number) | null = null;

            // Play + meter the AI's audio.
            const audioEl = document.createElement("audio");
            audioEl.autoplay = true;
            pc.ontrack = (e) => {
                const stream = e.streams[0]!;
                audioEl.srcObject = stream;
                aiMeter = createLevelMeter(audioCtx, stream);
            };// when OpenAI's voice arrives, play it out loud and also 
            //measure its volume so the interface can animate.

            // Capture the user's microphone.asks for permission
            const ms = await navigator.mediaDevices.getUserMedia({ audio: true });
            if (cancelled) {
                ms.getTracks().forEach((t) => t.stop());
                return;
            }
            userStreamRef.current = ms;
            userMeter = createLevelMeter(audioCtx, ms);

            pc.addTrack(ms.getTracks()[0]!);

            // SDP handshake with the backend.
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            const token = getInterviewToken(interviewId);
            if (!token) throw new SessionStartError(401);
            const sdpResponse = await fetch(`${BACKEND_URL}/api/v1/session/${interviewId}`, {
                method: "POST",
                body: offer.sdp,
                headers: { "Content-Type": "application/sdp", Authorization: `Bearer ${token}` },
            });
            if (!sdpResponse.ok) throw new SessionStartError(sdpResponse.status);
            const answer = { type: "answer" as const, sdp: await sdpResponse.text() };
            await pc.setRemoteDescription(answer);

            if (cancelled) return;
            setStatus("live");

            // Single animation loop drives both volume meters.
            const tick = () => {
                if (aiMeter) setAiLevel(aiMeter());
                if (userMeter) setUserLevel(userMeter());
                rafRef.current = requestAnimationFrame(tick);
            };
            rafRef.current = requestAnimationFrame(tick);
          } catch (err) {
            if (cancelled) return;
            cleanup();
            const deniedPermission =
                err instanceof DOMException &&
                (err.name === "NotAllowedError" || err.name === "PermissionDeniedError");
            setErrorMessage(
                deniedPermission
                    ? "Microphone access was denied. Please allow microphone access in your browser and try again."
                    : err instanceof SessionStartError
                      ? sessionErrorMessage(err.status)
                      : "We couldn't start the interview. Please check your connection and try again.",
            );
            setStatus("error");
          }
        })();

        return () => {
            cancelled = true;
            cleanup();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [interviewId]);

    function cleanup() {
        if (rafRef.current) cancelAnimationFrame(rafRef.current);
        userStreamRef.current?.getTracks().forEach((t) => t.stop());
        pcRef.current?.getSenders().forEach((s) => s.track?.stop());
        pcRef.current?.close();
        audioCtxRef.current?.close().catch(() => {});
    }

    function endInterview() {
        setStatus("ending");
        cleanup();
        navigate({ pathname: `/result/${interviewId}`, hash: tokenHash(getInterviewToken(interviewId)) });
    }

    const aiSpeaking = aiLevel > 0.06 && aiLevel >= userLevel;
    const userSpeaking = userLevel > 0.06 && userLevel > aiLevel;

    return (
        <main className="flex h-screen w-screen flex-col overflow-hidden">
            {/* Header */}
            <header className="flex items-center justify-between px-6 py-5">
                <div className="flex items-center gap-2 text-sm font-medium">
                    <span className="relative flex size-2.5">
                        <span
                            className={
                                status === "live"
                                    ? "absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75"
                                    : "hidden"
                            }
                        />
                        <span
                            className={
                                "relative inline-flex size-2.5 rounded-full " +
                                (status === "live"
                                    ? "bg-emerald-400"
                                    : status === "error"
                                      ? "bg-red-400"
                                      : "bg-amber-400")
                            }
                        />
                    </span>
                    {status === "connecting"
                        ? "Connecting…"
                        : status === "ending"
                          ? "Wrapping up…"
                          : status === "error"
                            ? "Connection issue"
                            : "Interview live"}
                </div>
                <span className="text-sm text-muted-foreground">AI Interview</span>
            </header>

            {/* Stage */}
            <div className="flex flex-1 items-center justify-center px-6">
                {status === "error" ? (
                    <div className="flex max-w-sm flex-col items-center gap-4 text-center">
                        <AlertTriangle className="size-7 text-red-400" />
                        <p className="text-sm text-muted-foreground">{errorMessage}</p>
                        <div className="flex gap-3">
                            <Button variant="outline" onClick={() => navigate("/")}>
                                Back to home
                            </Button>
                            <Button onClick={() => window.location.reload()}>Try again</Button>
                        </div>
                    </div>
                ) : status === "connecting" ? (
                    <div className="flex flex-col items-center gap-3 text-muted-foreground">
                        <Loader2 className="size-7 animate-spin" />
                        <p className="text-sm">Setting up your interview & microphone…</p>
                    </div>
                ) : (
                    <div className="flex w-full max-w-3xl items-center justify-center gap-12 sm:gap-24">
                        <VoiceOrb
                            level={aiLevel}
                            speaking={aiSpeaking}
                            label="Interviewer"
                            sublabel="Listening"
                            icon={Bot}
                            accent="violet"
                        />
                        <VoiceOrb
                            level={userLevel}
                            speaking={userSpeaking}
                            label="You"
                            sublabel="Mic on"
                            icon={User}
                            accent="emerald"
                        />
                    </div>
                )}
            </div>

            {/* Controls */}
            {status !== "error" && (
                <footer className="flex justify-center px-6 py-8">
                    <Button
                        variant="destructive"
                        size="lg"
                        onClick={endInterview}
                        disabled={status === "ending"}
                        className="gap-2 rounded-full px-6"
                    >
                        {status === "ending" ? (
                            <Loader2 className="size-4 animate-spin" />
                        ) : (
                            <PhoneOff className="size-4" />
                        )}
                        End interview
                    </Button>
                </footer>
            )}
        </main>
    );
}