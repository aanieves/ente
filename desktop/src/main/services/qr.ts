import type { DesktopCapturerSource, NativeImage } from "electron";
import {
    BrowserWindow,
    clipboard,
    desktopCapturer,
    dialog,
    screen,
    shell,
} from "electron";
import log from "../log";

interface QRDetectionResult {
    codes: { rawValue: string }[];
    supported: boolean;
}

const isWindows = process.platform === "win32";

const capturePrimaryDisplay = async (): Promise<NativeImage> => {
    const primarySize = screen.getPrimaryDisplay().size;
    const displays = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: primarySize,
    });

    if (!displays.length) throw new Error("No displays available for capture");

    const primaryDisplayId = `${screen.getPrimaryDisplay().id}`;
    const primaryDisplay =
        displays.find(
            (display: DesktopCapturerSource) =>
                display.display_id === primaryDisplayId,
        ) ?? displays[0];

    if (!primaryDisplay)
        throw new Error("Unable to determine display to capture for QR scan");

    const screenshot = primaryDisplay.thumbnail;
    if (screenshot.isEmpty())
        throw new Error("Empty screenshot returned by desktop capturer");

    return screenshot;
};

const detectQRCodes = async (
    image: NativeImage,
): Promise<QRDetectionResult> => {
    const scannerWindow = new BrowserWindow({
        show: false,
        webPreferences: {
            contextIsolation: true,
            sandbox: true,
            offscreen: true,
        },
    });

    try {
        await scannerWindow.loadURL("about:blank");
        const dataURL = image.toDataURL();
        const result = (await scannerWindow.webContents.executeJavaScript(
            `
                (async () => {
                    if (!("BarcodeDetector" in window))
                        return { supported: false, codes: [] };

                    const blob = await (await fetch(${JSON.stringify(
                        dataURL,
                    )})).blob();
                    const bitmap = await createImageBitmap(blob);
                    const detector = new BarcodeDetector({ formats: ["qr_code"] });
                    const codes = await detector.detect(bitmap);
                    return {
                        supported: true,
                        codes: codes.map(({ rawValue }) => ({ rawValue })),
                    };
                })();
            `,
            true,
        )) as QRDetectionResult;

        return result;
    } finally {
        scannerWindow.destroy();
    }
};

const looksLikeURL = (value: string) => {
    try {
        new URL(value);
        return true;
    } catch {
        return false;
    }
};

export const scanQRCodeFromScreenshot = async (
    mainWindow: BrowserWindow,
): Promise<void> => {
    if (!isWindows) {
        await dialog.showMessageBox(mainWindow, {
            type: "warning",
            message:
                "QR scanning from screenshots is only available on Windows.",
        });
        return;
    }

    try {
        const screenshot = await capturePrimaryDisplay();
        const detection = await detectQRCodes(screenshot);

        if (!detection.supported) {
            await dialog.showMessageBox(mainWindow, {
                type: "error",
                message: "QR detection is not available on this system.",
                detail: "Windows barcode detection support is required to scan QR codes without external tools.",
            });
            return;
        }

        if (!detection.codes.length) {
            await dialog.showMessageBox(mainWindow, {
                type: "info",
                message: "No QR code detected",
                detail: "Make sure the QR code is visible in your screenshot and try again.",
            });
            return;
        }

        const [primaryCode] = detection.codes;
        if (!primaryCode)
            throw new Error("Expected at least one QR code after detection");

        clipboard.writeText(primaryCode.rawValue);

        const additional = detection.codes.length - 1;
        const detailLines = [
            primaryCode.rawValue,
            "",
            "The detected value has been copied to your clipboard.",
        ];
        if (additional > 0)
            detailLines.push(`${additional} additional QR code(s) were found.`);

        const openable = looksLikeURL(primaryCode.rawValue);
        const buttons = openable ? ["Open", "Close"] : ["Close"];
        const { response } = await dialog.showMessageBox(mainWindow, {
            type: "info",
            message: "QR code detected",
            detail: detailLines.join("\n"),
            buttons,
            defaultId: 0,
        });

        if (openable && response === 0)
            await shell.openExternal(primaryCode.rawValue);
    } catch (e) {
        log.error("Failed to scan QR code from screenshot", e);
        await dialog.showMessageBox(mainWindow, {
            type: "error",
            message: "Unable to scan QR code",
            detail:
                e instanceof Error
                    ? e.message
                    : "An unexpected error occurred while scanning.",
        });
    }
};
