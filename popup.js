const ENABLED_STORAGE_KEY = "youtubeOverlayEnabled";
const BRIGHTNESS_STORAGE_KEY = "youtubeOverlayBrightness";
const STATS_STORAGE_KEY = "youtubeSpeedStats";
const SHOW_DETAILS_STORAGE_KEY = "youtubeOverlayShowDetails";
const DEFAULT_SPEED_STORAGE_KEY = "assistDefaultPlaybackSpeed";
const SESSION_TOKEN_STORAGE_KEY = "assistSessionToken";
const LAST_SYNCED_STORAGE_KEY = "assistLastSyncedAt";
const DEFAULT_BRIGHTNESS = 58;
const DEFAULT_PLAYBACK_SPEED = 1.5;
const PLAYBACK_SPEED_OPTIONS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const API_BASE_URL = "https://assist-web-gold.vercel.app";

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

const getDateKey = (date) => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
};

const buildLastDays = (dailySavedByDate = {}, count = 7) => {
    const days = [];
    const today = new Date();

    for (let offset = count - 1; offset >= 0; offset -= 1) {
        const date = new Date(today);
        date.setHours(12, 0, 0, 0);
        date.setDate(today.getDate() - offset);
        const key = getDateKey(date);
        const seconds = Number.isFinite(dailySavedByDate[key]) ? dailySavedByDate[key] : 0;
        days.push({
            key,
            seconds,
            label: date.toLocaleDateString(undefined, { weekday: "short" })
        });
    }

    return days;
};

const normalizeStats = (value) => {
    const stats = value && typeof value === "object" ? value : {};
    const dailySavedByDate =
        stats.dailySavedByDate && typeof stats.dailySavedByDate === "object" ? stats.dailySavedByDate : {};

    return {
        totalSavedSeconds: Number.isFinite(stats.totalSavedSeconds) ? stats.totalSavedSeconds : 0,
        dailySavedByDate,
        videos: stats.videos && typeof stats.videos === "object" ? stats.videos : {}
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

const normalizePlaybackSpeed = (value) => {
    const speed = Number(value);
    return PLAYBACK_SPEED_OPTIONS.includes(speed) ? speed : DEFAULT_PLAYBACK_SPEED;
};

const loadStorageState = async () => {
    const result = await chrome.storage.local.get([
        ENABLED_STORAGE_KEY,
        BRIGHTNESS_STORAGE_KEY,
        STATS_STORAGE_KEY,
        SHOW_DETAILS_STORAGE_KEY,
        DEFAULT_SPEED_STORAGE_KEY,
        SESSION_TOKEN_STORAGE_KEY,
        LAST_SYNCED_STORAGE_KEY
    ]);

    return {
        enabled: result[ENABLED_STORAGE_KEY] !== false,
        brightness: Number.isFinite(result[BRIGHTNESS_STORAGE_KEY])
            ? result[BRIGHTNESS_STORAGE_KEY]
            : DEFAULT_BRIGHTNESS,
        showDetails: result[SHOW_DETAILS_STORAGE_KEY] === true,
        defaultSpeed: normalizePlaybackSpeed(result[DEFAULT_SPEED_STORAGE_KEY]),
        sessionToken: typeof result[SESSION_TOKEN_STORAGE_KEY] === "string" ? result[SESSION_TOKEN_STORAGE_KEY] : "",
        lastSyncedAt: Number.isFinite(result[LAST_SYNCED_STORAGE_KEY]) ? result[LAST_SYNCED_STORAGE_KEY] : null,
        stats: normalizeStats(result[STATS_STORAGE_KEY])
    };
};

const mergeDailySavedByDate = (left = {}, right = {}) => {
    const merged = { ...left };

    for (const [day, value] of Object.entries(right)) {
        const leftValue = Number.isFinite(merged[day]) ? merged[day] : 0;
        const rightValue = Number.isFinite(value) ? value : 0;
        merged[day] = Math.max(leftValue, rightValue);
    }

    return merged;
};

const sumDailySaved = (dailySavedByDate = {}) =>
    Object.values(dailySavedByDate).reduce((total, value) => total + (Number.isFinite(value) ? value : 0), 0);

const sumVideoSaved = (videos = {}) =>
    Object.values(videos).reduce((total, video) => {
        const saved = Number(video?.savedSeconds);
        return total + (Number.isFinite(saved) ? saved : 0);
    }, 0);

const resolveTotalSavedSeconds = ({ totalSavedSeconds = 0, dailySavedByDate = {}, videos = {} } = {}) =>
    Math.max(
        Number.isFinite(totalSavedSeconds) ? totalSavedSeconds : 0,
        sumDailySaved(dailySavedByDate),
        sumVideoSaved(videos)
    );

const buildSyncPayload = (state) => {
    const totalSavedSeconds = resolveTotalSavedSeconds(state.stats);

    return {
        settings: {
            enabled: state.enabled,
            defaultSpeed: state.defaultSpeed,
            brightness: state.brightness,
            showDetails: state.showDetails,
            updatedAt: Date.now()
        },
        stats: {
            totalSavedSeconds,
            dailySavedByDate: state.stats.dailySavedByDate
        },
        extensionVersion: chrome.runtime.getManifest().version
    };
};

const applySyncedState = async (snapshot, existingStats) => {
    const settings = snapshot?.settings ?? {};
    const stats = snapshot?.stats ?? {};
    const dailySavedByDate = mergeDailySavedByDate(
        existingStats?.dailySavedByDate,
        stats.dailySavedByDate
    );
    const totalSavedSeconds = Math.max(
        resolveTotalSavedSeconds({
            ...existingStats,
            dailySavedByDate
        }),
        Number.isFinite(stats.totalSavedSeconds) ? stats.totalSavedSeconds : 0,
        sumDailySaved(dailySavedByDate)
    );

    await chrome.storage.local.set({
        [ENABLED_STORAGE_KEY]: settings.enabled !== false,
        [DEFAULT_SPEED_STORAGE_KEY]: normalizePlaybackSpeed(settings.defaultSpeed),
        [BRIGHTNESS_STORAGE_KEY]: Number.isFinite(settings.brightness)
            ? settings.brightness
            : DEFAULT_BRIGHTNESS,
        [SHOW_DETAILS_STORAGE_KEY]: settings.showDetails === true,
        [STATS_STORAGE_KEY]: {
            ...existingStats,
            totalSavedSeconds,
            dailySavedByDate
        },
        [LAST_SYNCED_STORAGE_KEY]: Date.now()
    });
};

const repairLocalStatsIfNeeded = async () => {
    const result = await chrome.storage.local.get([STATS_STORAGE_KEY]);
    const stats = normalizeStats(result[STATS_STORAGE_KEY]);
    const repairedTotal = resolveTotalSavedSeconds(stats);

    if (repairedTotal > (stats.totalSavedSeconds || 0)) {
        await chrome.storage.local.set({
            [STATS_STORAGE_KEY]: {
                ...stats,
                totalSavedSeconds: repairedTotal
            }
        });
        return repairedTotal;
    }

    return stats.totalSavedSeconds;
};

const friendlyAuthError = (error) => {
    const message = String(error?.message || error || "");
    const lower = message.toLowerCase();

    if (lower.includes("only one web auth flow")) {
        return "Sign-in is already open. Close the other Google window and try again.";
    }

    if (lower.includes("redirect_uri")) {
        return "Google sign-in is misconfigured. Ask the developer to update the redirect URI.";
    }

    if (lower.includes("bad client id") || lower.includes("invalid_client")) {
        return "Google sign-in is misconfigured. Please try again in a few minutes.";
    }

    if (lower.includes("access_denied") || lower.includes("the user did not approve") || lower.includes("cancelled")) {
        return "Sign-in was cancelled.";
    }

    if (lower.includes("failed to fetch") || lower.includes("network")) {
        return "Could not reach Assist sync server. Make sure it is running.";
    }

    if (lower.includes("failed to verify google") || lower.includes("audience mismatch") || lower.includes("not configured")) {
        return message;
    }

    return "Sign-in failed. Please try again.";
};

const apiRequest = async (path, { method = "GET", token, body } = {}) => {
    const response = await fetch(`${API_BASE_URL}${path}`, {
        method,
        headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: body ? JSON.stringify(body) : undefined
    });

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw new Error(payload.error || `Request failed (${response.status})`);
    }

    return payload;
};

const getGoogleClientId = () => chrome.runtime.getManifest()?.oauth2?.client_id || "";

let googleAuthInFlight = false;

const getGoogleAccessToken = () =>
    new Promise((resolve, reject) => {
        if (googleAuthInFlight) {
            reject(new Error("Only one web auth flow is allowed at a time."));
            return;
        }

        const clientId = getGoogleClientId();
        if (!clientId) {
            reject(new Error("Missing Google OAuth client ID in manifest"));
            return;
        }

        const redirectUri = chrome.identity.getRedirectURL();
        const nonce = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
        authUrl.searchParams.set("client_id", clientId);
        authUrl.searchParams.set("response_type", "id_token token");
        authUrl.searchParams.set("redirect_uri", redirectUri);
        authUrl.searchParams.set(
            "scope",
            "openid https://www.googleapis.com/auth/userinfo.profile"
        );
        authUrl.searchParams.set("nonce", nonce);
        authUrl.searchParams.set("prompt", "select_account");

        googleAuthInFlight = true;

        chrome.identity.launchWebAuthFlow(
            {
                url: authUrl.toString(),
                interactive: true
            },
            (responseUrl) => {
                googleAuthInFlight = false;

                if (chrome.runtime.lastError || !responseUrl) {
                    reject(new Error(chrome.runtime.lastError?.message || "Google sign-in failed"));
                    return;
                }

                const hash = new URL(responseUrl).hash.replace(/^#/, "");
                const params = new URLSearchParams(hash);
                const accessToken = params.get("access_token");
                const idToken = params.get("id_token");

                if (!accessToken && !idToken) {
                    const query = new URL(responseUrl).searchParams;
                    reject(new Error(query.get("error") || params.get("error") || "No Google token returned"));
                    return;
                }

                resolve({ accessToken, idToken });
            }
        );
    });

const revokeGoogleToken = async (token) => {
    if (!token) {
        return;
    }

    try {
        await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, {
            method: "POST",
            headers: {
                "Content-type": "application/x-www-form-urlencoded"
            }
        });
    } catch (error) {
        // Ignore revoke failures on sign-out.
    }
};

document.addEventListener("DOMContentLoaded", async () => {
    const toggleEl = document.getElementById("toggleTracking");
    const toggleDetailsEl = document.getElementById("toggleDetails");
    const totalSavedEl = document.getElementById("totalSaved");
    const brightnessSliderEl = document.getElementById("brightnessSlider");
    const brightnessValueEl = document.getElementById("brightnessValue");
    const defaultSpeedEl = document.getElementById("defaultSpeed");
    const statusChipEl = document.getElementById("statusChip");
    const signedOutRowEl = document.getElementById("signedOutRow");
    const signedInRowEl = document.getElementById("signedInRow");
    const signInButtonEl = document.getElementById("signInButton");
    const signOutButtonEl = document.getElementById("signOutButton");
    const syncStatusTextEl = document.getElementById("syncStatusText");
    const authErrorEl = document.getElementById("authError");
    const tabSettingsEl = document.getElementById("tabSettings");
    const tabStatsEl = document.getElementById("tabStats");
    const panelSettingsEl = document.getElementById("panelSettings");
    const panelStatsEl = document.getElementById("panelStats");
    const statsTodayEl = document.getElementById("statsToday");
    const statsWeekEl = document.getElementById("statsWeek");
    const statsAllTimeEl = document.getElementById("statsAllTime");
    const dailyListEl = document.getElementById("dailyList");
    const dailyEmptyEl = document.getElementById("dailyEmpty");

    let sessionToken = "";
    let syncInFlight = false;

    const setSignInButtonLabel = (label) => {
        const labelEl = signInButtonEl.querySelector("span");
        if (labelEl) {
            labelEl.textContent = label;
            return;
        }

        signInButtonEl.textContent = label;
    };

    const renderBrightness = (brightness) => {
        brightnessSliderEl.value = String(brightness);
        brightnessValueEl.textContent = `${brightness}%`;
    };

    const renderTotalSaved = (seconds) => {
        totalSavedEl.textContent = formatSeconds(seconds);
    };

    const setActiveTab = (tabName) => {
        const isSettings = tabName === "settings";
        tabSettingsEl.classList.toggle("active", isSettings);
        tabStatsEl.classList.toggle("active", !isSettings);
        panelSettingsEl.classList.toggle("active", isSettings);
        panelStatsEl.classList.toggle("active", !isSettings);
    };

    const renderStats = (stats) => {
        const days = buildLastDays(stats.dailySavedByDate, 7);
        const todaySeconds = days[days.length - 1]?.seconds || 0;
        const weekSeconds = days.reduce((total, day) => total + day.seconds, 0);
        const allTimeSeconds = resolveTotalSavedSeconds(stats);
        const maxDay = Math.max(...days.map((day) => day.seconds), 1);

        statsTodayEl.textContent = formatSeconds(todaySeconds);
        statsWeekEl.textContent = formatSeconds(weekSeconds);
        statsAllTimeEl.textContent = formatSeconds(allTimeSeconds);

        const hasAnyDay = days.some((day) => day.seconds > 0);
        dailyEmptyEl.style.display = hasAnyDay ? "none" : "block";
        dailyListEl.innerHTML = days
            .map((day) => {
                const width = `${Math.max(4, (day.seconds / maxDay) * 100).toFixed(1)}%`;
                return [
                    '<div class="day-row">',
                    `<div class="day-label">${day.label}</div>`,
                    '<div class="day-track"><div class="day-fill" style="width:' + width + ';"></div></div>',
                    `<div class="day-value">${formatSeconds(day.seconds)}</div>`,
                    "</div>"
                ].join("");
            })
            .join("");
    };

    const setAuthError = (message) => {
        if (!message) {
            authErrorEl.style.display = "none";
            authErrorEl.textContent = "";
            return;
        }

        authErrorEl.style.display = "block";
        authErrorEl.textContent = message;
    };

    const renderAuthState = ({ signedIn, lastSyncedAt }) => {
        statusChipEl.textContent = signedIn ? "Synced" : "Local";
        statusChipEl.classList.toggle("synced", signedIn);

        signedOutRowEl.style.display = signedIn ? "none" : "block";
        signedInRowEl.style.display = signedIn ? "block" : "none";

        if (signedIn && lastSyncedAt) {
            syncStatusTextEl.textContent = `Last synced ${new Date(lastSyncedAt).toLocaleString()}`;
        } else if (signedIn) {
            syncStatusTextEl.textContent = "Sync ready";
        }
    };

    const syncNow = async ({ showErrors = false } = {}) => {
        if (!sessionToken || syncInFlight) {
            return;
        }

        syncInFlight = true;
        signInButtonEl.disabled = true;
        signOutButtonEl.disabled = true;

        try {
            await repairLocalStatsIfNeeded();
            const state = await loadStorageState();
            const payload = buildSyncPayload(state);
            const snapshot = await apiRequest("/api/sync", {
                method: "POST",
                token: sessionToken,
                body: payload
            });

            await applySyncedState(snapshot, state.stats);
            const nextState = await loadStorageState();
            toggleEl.checked = nextState.enabled;
            toggleDetailsEl.checked = nextState.showDetails;
            defaultSpeedEl.value = String(nextState.defaultSpeed);
            renderBrightness(nextState.brightness);
            renderTotalSaved(nextState.stats.totalSavedSeconds);
            renderStats(nextState.stats);
            renderAuthState({ signedIn: true, lastSyncedAt: nextState.lastSyncedAt });
            setAuthError("");
        } catch (error) {
            if (showErrors) {
                setAuthError(friendlyAuthError(error));
            }
        } finally {
            syncInFlight = false;
            signInButtonEl.disabled = false;
            signOutButtonEl.disabled = false;
        }
    };

    try {
        const repairedTotal = await repairLocalStatsIfNeeded();
        const state = await loadStorageState();
        sessionToken = state.sessionToken;
        toggleEl.checked = state.enabled;
        toggleDetailsEl.checked = state.showDetails;
        defaultSpeedEl.value = String(state.defaultSpeed);
        renderBrightness(state.brightness);
        renderTotalSaved(Math.max(state.stats.totalSavedSeconds, repairedTotal || 0));
        renderStats({
            ...state.stats,
            totalSavedSeconds: Math.max(state.stats.totalSavedSeconds, repairedTotal || 0)
        });
        renderAuthState({ signedIn: Boolean(sessionToken), lastSyncedAt: state.lastSyncedAt });

        tabSettingsEl.addEventListener("click", () => setActiveTab("settings"));
        tabStatsEl.addEventListener("click", () => setActiveTab("stats"));

        const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const tab = tabs[0];

        if (!tab?.id) {
            toggleEl.disabled = true;
            toggleDetailsEl.disabled = true;
            brightnessSliderEl.disabled = true;
            defaultSpeedEl.disabled = true;
        }

        const isYoutube = tab?.url?.includes("youtube.com");

        if (tab?.id && isYoutube) {
            try {
                await ensureContentScript(tab);
            } catch (error) {
                toggleEl.disabled = true;
                toggleDetailsEl.disabled = true;
                brightnessSliderEl.disabled = true;
                defaultSpeedEl.disabled = true;
            }
        }

        if (sessionToken) {
            syncNow();
        }

        toggleEl.addEventListener("change", async () => {
            await chrome.storage.local.set({ [ENABLED_STORAGE_KEY]: toggleEl.checked });
            syncNow();
        });

        toggleDetailsEl.addEventListener("change", async () => {
            await chrome.storage.local.set({ [SHOW_DETAILS_STORAGE_KEY]: toggleDetailsEl.checked });
            syncNow();
        });

        brightnessSliderEl.addEventListener("input", async () => {
            const brightness = Number(brightnessSliderEl.value);
            renderBrightness(brightness);
            await chrome.storage.local.set({ [BRIGHTNESS_STORAGE_KEY]: brightness });
        });

        brightnessSliderEl.addEventListener("change", () => {
            syncNow();
        });

        defaultSpeedEl.addEventListener("change", async () => {
            const defaultSpeed = normalizePlaybackSpeed(defaultSpeedEl.value);
            defaultSpeedEl.value = String(defaultSpeed);
            await chrome.storage.local.set({ [DEFAULT_SPEED_STORAGE_KEY]: defaultSpeed });

            if (tab?.id && isYoutube) {
                try {
                    await sendMessageToTab(tab.id, {
                        type: "apply-default-speed",
                        speed: defaultSpeed,
                        force: true
                    });
                } catch (error) {
                    // Storage listener in content script will still apply the change.
                }
            }

            syncNow();
        });

        signInButtonEl.addEventListener("click", async () => {
            setAuthError("");
            signInButtonEl.disabled = true;
            setSignInButtonLabel("Signing in…");

            try {
                const googleTokens = await getGoogleAccessToken();
                const authResult = await apiRequest("/api/auth/google", {
                    method: "POST",
                    body: {
                        accessToken: googleTokens.accessToken || undefined,
                        idToken: googleTokens.idToken || undefined
                    }
                });

                sessionToken = authResult.token;
                await chrome.storage.local.set({
                    [SESSION_TOKEN_STORAGE_KEY]: sessionToken,
                    assistGoogleAccessToken: googleTokens.accessToken || ""
                });
                renderAuthState({ signedIn: true, lastSyncedAt: null });
                await syncNow({ showErrors: true });
            } catch (error) {
                setAuthError(friendlyAuthError(error));
                renderAuthState({ signedIn: false, lastSyncedAt: null });
            } finally {
                signInButtonEl.disabled = false;
                setSignInButtonLabel("Sign in with Google");
            }
        });

        signOutButtonEl.addEventListener("click", async () => {
            setAuthError("");
            try {
                const stored = await chrome.storage.local.get(["assistGoogleAccessToken"]);
                await revokeGoogleToken(stored.assistGoogleAccessToken);
            } catch (error) {
                // Ignore token cleanup failures on sign-out.
            }

            sessionToken = "";
            await chrome.storage.local.remove([
                SESSION_TOKEN_STORAGE_KEY,
                LAST_SYNCED_STORAGE_KEY,
                "assistGoogleAccessToken"
            ]);
            renderAuthState({ signedIn: false, lastSyncedAt: null });
        });

        chrome.storage.onChanged.addListener((changes, areaName) => {
            if (areaName !== "local") {
                return;
            }

            if (changes[ENABLED_STORAGE_KEY]) {
                toggleEl.checked = changes[ENABLED_STORAGE_KEY].newValue !== false;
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
                renderTotalSaved(resolveTotalSavedSeconds(stats));
                renderStats(stats);
            }

            if (changes[DEFAULT_SPEED_STORAGE_KEY]) {
                defaultSpeedEl.value = String(normalizePlaybackSpeed(changes[DEFAULT_SPEED_STORAGE_KEY].newValue));
            }

            if (changes[SESSION_TOKEN_STORAGE_KEY]) {
                sessionToken =
                    typeof changes[SESSION_TOKEN_STORAGE_KEY].newValue === "string"
                        ? changes[SESSION_TOKEN_STORAGE_KEY].newValue
                        : "";
                renderAuthState({
                    signedIn: Boolean(sessionToken),
                    lastSyncedAt: null
                });
            }

            if (changes[LAST_SYNCED_STORAGE_KEY] && sessionToken) {
                renderAuthState({
                    signedIn: true,
                    lastSyncedAt: Number.isFinite(changes[LAST_SYNCED_STORAGE_KEY].newValue)
                        ? changes[LAST_SYNCED_STORAGE_KEY].newValue
                        : null
                });
            }
        });
    } catch (error) {
        toggleEl.disabled = true;
        toggleDetailsEl.disabled = true;
        brightnessSliderEl.disabled = true;
        defaultSpeedEl.disabled = true;
        signInButtonEl.disabled = true;
        setAuthError(error.message || "Popup failed to load");
    }
});
