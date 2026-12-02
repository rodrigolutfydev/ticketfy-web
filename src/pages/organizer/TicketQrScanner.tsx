import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useI18n } from "../../i18n/LocaleContext";
import { readTicketQrCode } from "../../utils/security";

type CameraStatus = "opening" | "reading" | "denied" | "unavailable";

export default function TicketQrScanner({ onScan }: { onScan: (code: string) => void }) {
  const { t } = useI18n();
  const c = t.organizer.checkIn;
  const videoRef = useRef<HTMLVideoElement>(null);
  const [status, setStatus] = useState<CameraStatus>("opening");
  const [invalidQr, setInvalidQr] = useState(false);
  const reportScan = useEffectEvent(onScan);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !navigator.mediaDevices?.getUserMedia) {
      setStatus("unavailable");
      return;
    }

    let stopped = false;
    let timer: number | undefined;
    let stream: MediaStream | undefined;
    const stopTracks = (media: MediaStream) => media.getTracks().forEach((track) => track.stop());

    const stop = () => {
      stopped = true;
      window.clearTimeout(timer);
      if (stream) stopTracks(stream);
      video.srcObject = null;
    };

    async function openCamera(preview: HTMLVideoElement) {
      try {
        const canvas = document.createElement("canvas");
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) throw new Error("Canvas unavailable");
        const { default: decodeQr } = await import("jsqr");
        if (stopped) return;

        const media = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: "environment" } },
        });
        if (stopped) {
          stopTracks(media);
          return;
        }
        stream = media;
        for (const track of media.getVideoTracks()) {
          track.addEventListener("ended", () => {
            if (stopped) return;
            stop();
            setStatus("unavailable");
          }, { once: true });
        }
        preview.srcObject = media;
        await preview.play();
        if (stopped) return;
        setStatus("reading");

        function scanFrame(surface: CanvasRenderingContext2D) {
          if (preview.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && preview.videoWidth && preview.videoHeight) {
            const scale = Math.min(1, 960 / Math.max(preview.videoWidth, preview.videoHeight));
            const width = Math.max(1, Math.round(preview.videoWidth * scale));
            const height = Math.max(1, Math.round(preview.videoHeight * scale));
            if (canvas.width !== width || canvas.height !== height) {
              canvas.width = width;
              canvas.height = height;
            }
            surface.drawImage(preview, 0, 0, width, height);
            const { data } = surface.getImageData(0, 0, width, height);
            const result = decodeQr(data, width, height);
            if (result) {
              const code = readTicketQrCode(result.data);
              if (code) {
                stop();
                reportScan(code);
                return;
              }
              setInvalidQr(true);
            }
          }
          timer = window.setTimeout(() => scanFrame(surface), 150);
        }

        scanFrame(context);
      } catch (error) {
        if (stopped) return;
        stop();
        const denied = error instanceof DOMException && error.name === "NotAllowedError";
        setStatus(denied ? "denied" : "unavailable");
      }
    }

    void openCamera(video);
    return stop;
  }, []);

  return (
    <div className="mt-3 space-y-2">
      <video
        ref={videoRef}
        muted
        playsInline
        className="aspect-[4/3] max-h-80 w-full rounded-xl bg-black object-contain"
        hidden={status !== "reading"}
        aria-label={c.cameraPreview}
      />
      <p role="status" className="text-sm text-muted">
        {status === "reading" && (invalidQr ? c.invalidQr : c.cameraHint)}
        {status === "opening" && c.cameraOpening}
        {status === "denied" && c.cameraDenied}
        {status === "unavailable" && c.cameraUnavailable}
      </p>
    </div>
  );
}
