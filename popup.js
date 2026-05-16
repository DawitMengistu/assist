const ENABLED_STORAGE_KEY = "youtubeOverlayEnabled";
const BRIGHTNESS_STORAGE_KEY = "youtubeOverlayBrightness";
const STATS_STORAGE_KEY = "youtubeSpeedStats";
const SHOW_DETAILS_STORAGE_KEY = "youtubeOverlayShowDetails";
const DEFAULT_BRIGHTNESS = 58;

const formatSeconds = (seconds) => {
    const totalSeconds = Math.abs(Math.floor(Number.isFinite(seconds) ? seconds : 0));
    const sign = seconds < 0 ? "-" : "";
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const remainingSeconds = totalSeconds % 60;

    if (days > 0) {
        return `${sign}${days}d ${hours}h ${minutes}m`;
    }

    if (hours > 0) {
        return `${sign}${hours}h ${minutes}m ${remainingSeconds}s`;
    }

    if (minutes > 0) {
        return `${sign}${minutes}m ${remainingSeconds}s`;
    }

    return `${sign}${remainingSeconds}s`;
};

const normalizeStats = (value) => {
    const stats = value && typeof value === "object" ? value : {};
    return {
        totalSavedSeconds: Number.isFinite(stats.totalSavedSeconds) ? stats.totalSavedSeconds : 0
    };
};

const sendMessageToTab = (tabId, message) =>
    new Promise((resolve, reject) => {
        chrome.tabs.sendMessage(tabId, message, (response) => {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }

            resolve(response);
        });
    });

const ensureContentScript = async (tab) => {
    if (!tab?.id || !tab.url?.includes("youtube.com")) {
        return null;
    }

    try {
        return await sendMessageToTab(tab.id, { type: "ping-content-script" });
    } catch (error) {
        await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ["content.js"]
        });

        return sendMessageToTab(tab.id, { type: "ping-content-script" });
    }
};

const loadStorageState = async () => {
    const result = await chrome.storage.local.get([
        ENABLED_STORAGE_KEY,
        BRIGHTNESS_STORAGE_KEY,
        STATS_STORAGE_KEY,
        SHOW_DETAILS_STORAGE_KEY
    ]);

    return {
        enabled: result[ENABLED_STORAGE_KEY] !== false,
        brightness: Number.isFinite(result[BRIGHTNESS_STORAGE_KEY])
            ? result[BRIGHTNESS_STORAGE_KEY]
            : DEFAULT_BRIGHTNESS,
        showDetails: result[SHOW_DETAILS_STORAGE_KEY] === true,
        stats: normalizeStats(result[STATS_STORAGE_KEY])
    };
};

document.addEventListener("DOMContentLoaded", async () => {
    const toggleEl = document.getElementById("toggleTracking");
    const toggleDetailsEl = document.getElementById("toggleDetails");
    const totalSavedEl = document.getElementById("totalSaved");
    const brightnessSliderEl = document.getElementById("brightnessSlider");
    const brightnessValueEl = document.getElementById("brightnessValue");

    const renderBrightness = (brightness) => {
        brightnessSliderEl.value = String(brightness);
        brightnessValueEl.textContent = `${brightness}%`;
    };

    const renderTotalSaved = (seconds) => {
        totalSavedEl.textContent = formatSeconds(seconds);
    };

    try {
        const state = await loadStorageState();
        toggleEl.checked = state.enabled;
        toggleDetailsEl.checked = state.showDetails;
        renderBrightness(state.brightness);
        renderTotalSaved(state.stats.totalSavedSeconds);

        const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const tab = tabs[0];

        if (!tab?.id) {
            toggleEl.disabled = true;
            toggleDetailsEl.disabled = true;
            brightnessSliderEl.disabled = true;
            return;
        }

        const isYoutube = tab.url?.includes("youtube.com");

        if (isYoutube) {
            try {
                await ensureContentScript(tab);
            } catch (error) {
                toggleEl.disabled = true;
                toggleDetailsEl.disabled = true;
                brightnessSliderEl.disabled = true;
            }
        }

        toggleEl.addEventListener("change", async () => {
            const nextEnabled = toggleEl.checked;
            await chrome.storage.local.set({ [ENABLED_STORAGE_KEY]: nextEnabled });
        });

        toggleDetailsEl.addEventListener("change", async () => {
            await chrome.storage.local.set({ [SHOW_DETAILS_STORAGE_KEY]: toggleDetailsEl.checked });
        });

        brightnessSliderEl.addEventListener("input", async () => {
            const brightness = Number(brightnessSliderEl.value);
            renderBrightness(brightness);
            await chrome.storage.local.set({ [BRIGHTNESS_STORAGE_KEY]: brightness });
        });

        chrome.storage.onChanged.addListener((changes, areaName) => {
            if (areaName !== "local") {
                return;
            }

            if (changes[ENABLED_STORAGE_KEY]) {
                const enabled = changes[ENABLED_STORAGE_KEY].newValue !== false;
                toggleEl.checked = enabled;
            }

            if (changes[SHOW_DETAILS_STORAGE_KEY]) {
                toggleDetailsEl.checked = changes[SHOW_DETAILS_STORAGE_KEY].newValue === true;
            }

            if (changes[BRIGHTNESS_STORAGE_KEY]) {
                const brightness = Number.isFinite(changes[BRIGHTNESS_STORAGE_KEY].newValue)
                    ? changes[BRIGHTNESS_STORAGE_KEY].newValue
                    : DEFAULT_BRIGHTNESS;
                renderBrightness(brightness);
            }

            if (changes[STATS_STORAGE_KEY]) {
                const stats = normalizeStats(changes[STATS_STORAGE_KEY].newValue);
                renderTotalSaved(stats.totalSavedSeconds);
            }
        });
    } catch (error) {
        toggleEl.disabled = true;
        toggleDetailsEl.disabled = true;
        brightnessSliderEl.disabled = true;
    }
});
