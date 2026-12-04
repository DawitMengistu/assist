if (window.__youtubeSpeedOverlayLoaded) {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message?.type === "ping-content-script") {
            window.dispatchEvent(new CustomEvent("assist-refresh-overlay"));
            sendResponse({ status: "running" });
            return;
        }

        if (message?.type === "apply-default-speed") {
            window.dispatchEvent(
                new CustomEvent("assist-apply-default-speed", {
                    detail: { speed: message.speed, force: message.force === true }
                })
            );
            sendResponse({ status: "applied" });
        }
    });
} else {
    window.__youtubeSpeedOverlayLoaded = true;

    const OVERLAY_ID = "youtube-settings-overlay";
    const PLAYER_HOST_SELECTOR = "#movie_player";
    const ENABLED_STORAGE_KEY = "youtubeOverlayEnabled";
    const BRIGHTNESS_STORAGE_KEY = "youtubeOverlayBrightness";
    const STATS_STORAGE_KEY = "youtubeSpeedStats";
    const SHOW_DETAILS_STORAGE_KEY = "youtubeOverlayShowDetails";
    const DEFAULT_SPEED_STORAGE_KEY = "assistDefaultPlaybackSpeed";
    const DEFAULT_BRIGHTNESS = 58;
    const DEFAULT_PLAYBACK_SPEED = 1.25;
    const PLAYBACK_SPEED_OPTIONS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
    const DEFAULT_DAILY_GOAL_SECONDS = 3600;
    const GOAL_STEP_SECONDS = 3600;

    let trackingEnabled = true;
    let defaultPlaybackSpeed = DEFAULT_PLAYBACK_SPEED;
    let userOverrodeSpeed = false;
    let applyingDefaultSpeed = false;
    let defaultSpeedAppliedForVideo = false;
    let defaultSpeedRetryTimeouts = [];
    let overlaySetupRetryTimeouts = [];
    let overlayBrightness = DEFAULT_BRIGHTNESS;
    let overlayShowDetails = false;
    let currentVideo = null;
    let currentVideoId = null;
    let currentVideoTitle = "";
    let currentVideoDuration = 0;
    let currentVideoSavedSeconds = 0;
    let currentVideoTrackedSeconds = 0;
    let totalSavedTodaySeconds = 0;
    let pendingSavedSeconds = 0;
    let pendingTrackedSeconds = 0;
    let refreshInterval = null;
    let flushTimeout = null;
    let boundVideoCleanup = null;
    let statsWriteQueue = Promise.resolve();

    const sampleState = {
        lastMediaTime: null,
        lastWallTime: null,
        lastRate: 1
    };

    const storageGet = (keys) =>
        new Promise((resolve) => {
            chrome.storage.local.get(keys, resolve);
        });

    const storageSet = (value) =>
        new Promise((resolve, reject) => {
            chrome.storage.local.set(value, () => {
                if (chrome.runtime.lastError) {
                    reject(new Error(chrome.runtime.lastError.message));
                    return;
                }

                resolve();
            });
        });

    const getTodayKey = () => {
        const now = new Date();
        const year = now.getFullYear();
        const month = String(now.getMonth() + 1).padStart(2, "0");
        const day = String(now.getDate()).padStart(2, "0");
        return `${year}-${month}-${day}`;
    };

    const normalizeStats = (value) => {
        const stats = value && typeof value === "object" ? value : {};
        const videos = stats.videos && typeof stats.videos === "object" ? stats.videos : {};
        const dailySavedByDate =
            stats.dailySavedByDate && typeof stats.dailySavedByDate === "object" ? stats.dailySavedByDate : {};

        return {
            totalSavedSeconds: Number.isFinite(stats.totalSavedSeconds) ? stats.totalSavedSeconds : 0,
            videos,
            dailySavedByDate
        };
    };

    const formatSeconds = (seconds) => {
        if (!Number.isFinite(seconds)) {
            return "--:--";
        }

        const sign = seconds < 0 ? "-" : "";
        const absoluteSeconds = Math.abs(Math.floor(seconds));
        const hours = Math.floor(absoluteSeconds / 3600);
        const minutes = Math.floor((absoluteSeconds % 3600) / 60);
        const remainingSeconds = absoluteSeconds % 60;

        if (hours > 0) {
            return `${sign}${hours}:${String(minutes).padStart(2, "0")}:${String(remainingSeconds).padStart(2, "0")}`;
        }

        return `${sign}${minutes}:${String(remainingSeconds).padStart(2, "0")}`;
    };

    const formatCompactDuration = (seconds) => {
        const absoluteSeconds = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
        const hours = Math.floor(absoluteSeconds / 3600);
        const minutes = Math.floor((absoluteSeconds % 3600) / 60);
        const remainingSeconds = absoluteSeconds % 60;

        if (hours > 0) {
            return `${hours}h ${minutes}m ${remainingSeconds}s`;
        }

        if (minutes > 0) {
            return `${minutes}m ${remainingSeconds}s`;
        }

        return `${remainingSeconds}s`;
    };

    const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

    const normalizePlaybackSpeed = (value) => {
        const speed = Number(value);
        return PLAYBACK_SPEED_OPTIONS.includes(speed) ? speed : DEFAULT_PLAYBACK_SPEED;
    };

    const clearDefaultSpeedRetries = () => {
        for (const timeoutId of defaultSpeedRetryTimeouts) {
            clearTimeout(timeoutId);
        }

        defaultSpeedRetryTimeouts = [];
    };

    const clearOverlaySetupRetries = () => {
        for (const timeoutId of overlaySetupRetryTimeouts) {
            clearTimeout(timeoutId);
        }

        overlaySetupRetryTimeouts = [];
    };

    const scheduleOverlaySetupRetries = () => {
        clearOverlaySetupRetries();

        for (const delay of [0, 250, 600, 1200, 2500, 5000]) {
            const timeoutId = window.setTimeout(() => {
                if (window.location.pathname === "/watch") {
                    setupVideoOverlay();
                }
            }, delay);

            overlaySetupRetryTimeouts.push(timeoutId);
        }
    };

    const applyDefaultSpeed = (video, { force = false } = {}) => {
        if (!video) {
            return;
        }

        if (!force && userOverrodeSpeed) {
            return;
        }

        const targetSpeed = defaultPlaybackSpeed;
        if (Math.abs(video.playbackRate - targetSpeed) < 0.01) {
            if (force) {
                userOverrodeSpeed = false;
            }

            defaultSpeedAppliedForVideo = true;
            return;
        }

        applyingDefaultSpeed = true;

        try {
            video.playbackRate = targetSpeed;

            const player = document.getElementById("movie_player");
            if (player && typeof player.setPlaybackRate === "function") {
                player.setPlaybackRate(targetSpeed);
            }
        } finally {
            applyingDefaultSpeed = false;
        }

        if (force) {
            userOverrodeSpeed = false;
        }

        defaultSpeedAppliedForVideo = true;
    };

    const scheduleDefaultSpeedRetries = (video) => {
        clearDefaultSpeedRetries();

        for (const delay of [50, 150, 350, 700, 1200, 2000]) {
            const timeoutId = window.setTimeout(() => {
                if (video === currentVideo && video.isConnected && !userOverrodeSpeed) {
                    applyDefaultSpeed(video);
                }
            }, delay);

            defaultSpeedRetryTimeouts.push(timeoutId);
        }
    };

    const getCurrentVideoId = () => {
        if (window.location.pathname !== "/watch") {
            return null;
        }

        return new URLSearchParams(window.location.search).get("v");
    };

    const getCurrentWatchKey = () => `${window.location.pathname}?${window.location.search}`;
    let lastKnownWatchKey = getCurrentWatchKey();

    const getOverlay = () => document.getElementById(OVERLAY_ID);

    const getTodayGoalSeconds = () => {
        const goalSteps = Math.max(1, Math.ceil(totalSavedTodaySeconds / GOAL_STEP_SECONDS));
        return goalSteps * GOAL_STEP_SECONDS;
    };

    const removeOverlay = () => {
        const overlay = getOverlay();
        if (overlay) {
            overlay.remove();
        }
    };

    const clearRefreshInterval = () => {
        if (refreshInterval) {
            clearInterval(refreshInterval);
            refreshInterval = null;
        }
    };

    const clearFlushTimeout = () => {
        if (flushTimeout) {
            clearTimeout(flushTimeout);
            flushTimeout = null;
        }
    };

    const resetSampleState = (video) => {
        sampleState.lastMediaTime = video?.currentTime ?? null;
        sampleState.lastWallTime = video ? performance.now() : null;
        sampleState.lastRate = video?.playbackRate ?? 1;
    };

    const applyOverlayBrightness = (overlay) => {
        const normalizedBrightness = clamp(overlayBrightness, 0, 100) / 100;
        const backgroundAlpha = 0.76 * normalizedBrightness;
        overlay.style.background = `rgba(20, 20, 20, ${backgroundAlpha.toFixed(2)})`;
        overlay.style.opacity = normalizedBrightness.toFixed(2);
    };

    const ensureOverlay = () => {
        if (!trackingEnabled) {
            return null;
        }

        const playerHost = document.querySelector(PLAYER_HOST_SELECTOR);
        if (!playerHost) {
            return null;
        }

        let overlay = getOverlay();
        if (overlay && overlay.parentElement !== playerHost) {
            overlay.remove();
            overlay = null;
        }

        if (!overlay) {
            overlay = document.createElement("div");
            overlay.id = OVERLAY_ID;
            overlay.style.position = "absolute";
            overlay.style.top = "16px";
            overlay.style.right = "16px";
            overlay.style.zIndex = "10000";
            overlay.style.padding = "12px";
            overlay.style.width = "240px";
            overlay.style.borderRadius = "14px";
            overlay.style.backdropFilter = "blur(10px)";
            overlay.style.color = "#f5f5f5";
            overlay.style.fontFamily = "Arial, sans-serif";
            overlay.style.fontSize = "12px";
            overlay.style.lineHeight = "1.45";
            overlay.style.pointerEvents = "none";
            overlay.style.boxShadow = "0 10px 30px rgba(0, 0, 0, 0.28)";
            overlay.style.border = "1px solid rgba(255, 255, 255, 0.12)";
            overlay.innerHTML = [
                '<div style="display:flex; align-items:baseline; justify-content:space-between; gap:10px; margin-bottom:4px;">',
                '<div data-field="today-caption" style="font-size:11px; color:rgba(255,255,255,0.68);">0:00 / 1:00:00</div>',
                '<div data-field="current-speed" style="font-size:11px; font-weight:600; color:rgba(255,255,255,0.72);">1x</div>',
                "</div>",
                '<div style="height:8px; border-radius:999px; background:rgba(62,62,62,0.95); overflow:hidden;">',
                '<div data-field="today-progress-fill" style="height:100%; width:0%; background:linear-gradient(90deg, #6b7280, #d1d5db);"></div>',
                "</div>",
                '<div data-field="details" style="display:none; margin-top:10px;">',
                '<div data-field="saved">Current video saved: --:--</div>',
                '<div data-field="predicted">Predicted total: --:--</div>',
                '<div data-field="tracked">Tracked at speed: --:--</div>',
                '<div data-field="speed">Speed: --</div>',
                '<div data-field="time" style="color:rgba(255,255,255,0.78);">Time: --:-- / --:--</div>',
                "</div>"
            ].join("");

            const computedPosition = window.getComputedStyle(playerHost).position;
            if (computedPosition === "static") {
                playerHost.style.position = "relative";
            }

            playerHost.appendChild(overlay);
        }

        applyOverlayBrightness(overlay);
        return overlay;
    };

    const setOverlayField = (overlay, field, value) => {
        const node = overlay.querySelector(`[data-field="${field}"]`);
        if (!node) {
            return;
        }

        if (field === "today-progress-fill") {
            node.style.width = value;
            return;
        }

        if (field === "details") {
            node.style.display = value;
            return;
        }

        node.textContent = value;
    };

    const getQualityLabel = () => {
        const player = document.getElementById("movie_player");
        if (!player || typeof player.getPlaybackQuality !== "function") {
            return null;
        }

        const quality = player.getPlaybackQuality();
        return quality || "Auto";
    };

    const computePredictedSavedSeconds = (video) => {
        if (!Number.isFinite(video.duration)) {
            return currentVideoSavedSeconds;
        }

        const remainingSeconds = Math.max(0, video.duration - video.currentTime);
        if (video.playbackRate === 1) {
            return currentVideoSavedSeconds;
        }

        return currentVideoSavedSeconds + (remainingSeconds - remainingSeconds / video.playbackRate);
    };

    const updateOverlay = (video) => {
        if (!trackingEnabled) {
            removeOverlay();
            return;
        }

        const overlay = ensureOverlay();
        if (!overlay) {
            return;
        }

        const todayGoalSeconds = getTodayGoalSeconds();
        const todayProgress = `${clamp((totalSavedTodaySeconds / todayGoalSeconds) * 100, 0, 100).toFixed(2)}%`;

        setOverlayField(overlay, "current-speed", video ? `${video.playbackRate}x` : "1x");
        setOverlayField(
            overlay,
            "today-caption",
            `${formatSeconds(totalSavedTodaySeconds)} / ${formatSeconds(todayGoalSeconds)}`
        );
        setOverlayField(overlay, "today-progress-fill", todayProgress);
        setOverlayField(overlay, "details", overlayShowDetails ? "block" : "none");

        if (!overlayShowDetails || !video) {
            return;
        }

        const qualityLabel = getQualityLabel();
        setOverlayField(overlay, "saved", `Current video saved: ${formatSeconds(currentVideoSavedSeconds)}`);
        setOverlayField(overlay, "predicted", `Predicted total: ${formatSeconds(computePredictedSavedSeconds(video))}`);
        setOverlayField(overlay, "tracked", `Tracked at speed: ${formatSeconds(currentVideoTrackedSeconds)}`);
        setOverlayField(
            overlay,
            "speed",
            `Speed: ${video.playbackRate}x${qualityLabel ? `  |  ${qualityLabel}` : ""}`
        );
        setOverlayField(
            overlay,
            "time",
            `Time: ${formatSeconds(video.currentTime)} / ${formatSeconds(video.duration)}`
        );
    };

    const queueStatsUpdate = (mutate) => {
        statsWriteQueue = statsWriteQueue.then(async () => {
            const result = await storageGet(STATS_STORAGE_KEY);
            const stats = normalizeStats(result[STATS_STORAGE_KEY]);
            const nextStats = mutate(stats);
            await storageSet({ [STATS_STORAGE_KEY]: nextStats });
            return nextStats;
        });

        return statsWriteQueue;
    };

    const flushPendingStats = async () => {
        clearFlushTimeout();

        if (!currentVideoId) {
            return;
        }

        if (pendingSavedSeconds === 0 && pendingTrackedSeconds === 0) {
            return;
        }

        const deltaSaved = pendingSavedSeconds;
        const deltaTracked = pendingTrackedSeconds;
        pendingSavedSeconds = 0;
        pendingTrackedSeconds = 0;

        try {
            const todayKey = getTodayKey();
            const nextStats = await queueStatsUpdate((stats) => {
                const existingVideo = stats.videos[currentVideoId] ?? {
                    savedSeconds: 0,
                    trackedSeconds: 0
                };

                stats.videos[currentVideoId] = {
                    ...existingVideo,
                    title: currentVideoTitle,
                    durationSeconds: currentVideoDuration,
                    savedSeconds: (existingVideo.savedSeconds ?? 0) + deltaSaved,
                    trackedSeconds: (existingVideo.trackedSeconds ?? 0) + deltaTracked,
                    updatedAt: Date.now()
                };

                stats.totalSavedSeconds += deltaSaved;
                stats.dailySavedByDate[todayKey] = (stats.dailySavedByDate[todayKey] ?? 0) + deltaSaved;
                return stats;
            });

            totalSavedTodaySeconds = Number.isFinite(nextStats.dailySavedByDate[todayKey])
                ? nextStats.dailySavedByDate[todayKey]
                : totalSavedTodaySeconds;
            updateOverlay(currentVideo);
        } catch (error) {
            pendingSavedSeconds += deltaSaved;
            pendingTrackedSeconds += deltaTracked;
        }
    };

    const scheduleStatsFlush = () => {
        if (flushTimeout) {
            return;
        }

        flushTimeout = window.setTimeout(() => {
            flushPendingStats();
        }, 1500);
    };

    const shouldCountPlaybackDelta = (mediaDelta, wallDelta, previousRate) => {
        if (!(mediaDelta > 0) || !(wallDelta > 0)) {
            return false;
        }

        const expectedDelta = wallDelta * Math.max(previousRate, 0);
        const tolerance = Math.max(1.25, expectedDelta * 0.9);
        return Math.abs(mediaDelta - expectedDelta) <= tolerance;
    };

    const samplePlayback = (video) => {
        if (!video || video !== currentVideo || !currentVideoId) {
            return;
        }

        const now = performance.now();
        const currentMediaTime = video.currentTime;
        const mediaDelta = currentMediaTime - (sampleState.lastMediaTime ?? currentMediaTime);
        const wallDelta = sampleState.lastWallTime ? (now - sampleState.lastWallTime) / 1000 : 0;
        const previousRate = sampleState.lastRate;

        if (shouldCountPlaybackDelta(mediaDelta, wallDelta, previousRate) && previousRate !== 1) {
            const savedDelta = mediaDelta - mediaDelta / previousRate;
            currentVideoSavedSeconds += savedDelta;
            currentVideoTrackedSeconds += mediaDelta;
            totalSavedTodaySeconds += savedDelta;
            pendingSavedSeconds += savedDelta;
            pendingTrackedSeconds += mediaDelta;
            scheduleStatsFlush();
        }

        sampleState.lastMediaTime = currentMediaTime;
        sampleState.lastWallTime = now;
        sampleState.lastRate = video.playbackRate;

        updateOverlay(video);
    };

    const bindVideoEvents = (video) => {
        const sampleAndRender = () => samplePlayback(video);
        const resetAndRender = () => {
            resetSampleState(video);

            if (!userOverrodeSpeed) {
                applyDefaultSpeed(video);
            }

            updateOverlay(video);
        };
        const onRateChange = () => {
            if (applyingDefaultSpeed || !defaultSpeedAppliedForVideo) {
                return;
            }

            if (Math.abs(video.playbackRate - defaultPlaybackSpeed) >= 0.01) {
                userOverrodeSpeed = true;
            }
        };

        const sampleEvents = ["timeupdate", "pause", "ratechange", "ended"];
        const resetEvents = ["seeking", "seeked", "loadedmetadata", "waiting", "playing"];

        for (const eventName of sampleEvents) {
            video.addEventListener(eventName, sampleAndRender);
        }

        video.addEventListener("ratechange", onRateChange);

        for (const eventName of resetEvents) {
            video.addEventListener(eventName, resetAndRender);
        }

        clearRefreshInterval();
        refreshInterval = setInterval(() => {
            if (!video.isConnected) {
                clearRefreshInterval();
                return;
            }

            samplePlayback(video);
        }, 500);

        boundVideoCleanup = () => {
            for (const eventName of sampleEvents) {
                video.removeEventListener(eventName, sampleAndRender);
            }

            video.removeEventListener("ratechange", onRateChange);

            for (const eventName of resetEvents) {
                video.removeEventListener(eventName, resetAndRender);
            }
        };
    };

    const loadStoredState = async (videoId) => {
        const result = await storageGet(STATS_STORAGE_KEY);
        const stats = normalizeStats(result[STATS_STORAGE_KEY]);
        const videoStats = stats.videos[videoId] ?? {};
        const todayKey = getTodayKey();

        return {
            savedSeconds: Number.isFinite(videoStats.savedSeconds) ? videoStats.savedSeconds : 0,
            trackedSeconds: Number.isFinite(videoStats.trackedSeconds) ? videoStats.trackedSeconds : 0,
            totalSavedTodaySeconds: Number.isFinite(stats.dailySavedByDate[todayKey]) ? stats.dailySavedByDate[todayKey] : 0
        };
    };

    const detachCurrentVideo = async () => {
        if (boundVideoCleanup) {
            boundVideoCleanup();
            boundVideoCleanup = null;
        }

        clearRefreshInterval();
        clearDefaultSpeedRetries();
        await flushPendingStats();
        clearFlushTimeout();

        userOverrodeSpeed = false;
        defaultSpeedAppliedForVideo = false;
        currentVideo = null;
        currentVideoId = null;
        currentVideoTitle = "";
        currentVideoDuration = 0;
        currentVideoSavedSeconds = 0;
        currentVideoTrackedSeconds = 0;
        pendingSavedSeconds = 0;
        pendingTrackedSeconds = 0;
        resetSampleState(null);
    };

    const setupVideoOverlay = async () => {
        if (window.location.pathname !== "/watch") {
            await detachCurrentVideo();
            removeOverlay();
            return;
        }

        const video = document.querySelector("video");
        const playerHost = document.querySelector(PLAYER_HOST_SELECTOR);
        const videoId = getCurrentVideoId();
        if (!video || !playerHost || !videoId) {
            scheduleOverlaySetupRetries();
            return;
        }

        clearOverlaySetupRetries();

        if (video !== currentVideo || videoId !== currentVideoId) {
            await detachCurrentVideo();
            currentVideo = video;
            currentVideoId = videoId;
            currentVideoTitle = document.title.replace(/\s*-\s*YouTube\s*$/, "");
            currentVideoDuration = Number.isFinite(video.duration) ? video.duration : 0;

            const storedState = await loadStoredState(videoId);
            if (video !== currentVideo || videoId !== currentVideoId) {
                return;
            }

            currentVideoSavedSeconds = storedState.savedSeconds;
            currentVideoTrackedSeconds = storedState.trackedSeconds;
            totalSavedTodaySeconds = storedState.totalSavedTodaySeconds;
            pendingSavedSeconds = 0;
            pendingTrackedSeconds = 0;
            userOverrodeSpeed = false;
            defaultSpeedAppliedForVideo = false;
            resetSampleState(video);
            bindVideoEvents(video);
            applyDefaultSpeed(video);
            scheduleDefaultSpeedRetries(video);
        }

        currentVideoTitle = document.title.replace(/\s*-\s*YouTube\s*$/, "");
        currentVideoDuration = Number.isFinite(video.duration) ? video.duration : currentVideoDuration;

        if (trackingEnabled) {
            updateOverlay(video);
        } else {
            removeOverlay();
        }
    };

    const handleWatchChange = async () => {
        const nextWatchKey = getCurrentWatchKey();
        if (nextWatchKey === lastKnownWatchKey) {
            if (window.location.pathname === "/watch" && !currentVideo) {
                setupVideoOverlay();
            }
            return;
        }

        lastKnownWatchKey = nextWatchKey;
        await detachCurrentVideo();
        removeOverlay();

        if (window.location.pathname === "/watch") {
            scheduleOverlaySetupRetries();
        }
    };

    const applyTrackingEnabledState = async (enabled) => {
        trackingEnabled = enabled;

        if (!trackingEnabled) {
            removeOverlay();
        }

        setupVideoOverlay();
    };

    const applyBrightnessState = (brightness) => {
        overlayBrightness = Number.isFinite(brightness) ? brightness : DEFAULT_BRIGHTNESS;
        const overlay = getOverlay();
        if (overlay) {
            applyOverlayBrightness(overlay);
        }
    };

    const applyShowDetailsState = (showDetails) => {
        overlayShowDetails = Boolean(showDetails);
        updateOverlay(currentVideo);
    };

    const applyDefaultSpeedState = (speed, { force = false } = {}) => {
        defaultPlaybackSpeed = normalizePlaybackSpeed(speed);

        if (!currentVideo) {
            return;
        }

        applyDefaultSpeed(currentVideo, { force });

        if (force) {
            scheduleDefaultSpeedRetries(currentVideo);
        }
    };

    window.addEventListener("assist-apply-default-speed", (event) => {
        applyDefaultSpeedState(event.detail?.speed, { force: event.detail?.force === true });
    });

    window.addEventListener("assist-refresh-overlay", () => {
        scheduleOverlaySetupRetries();
    });

    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message?.type === "ping-content-script") {
            scheduleOverlaySetupRetries();
            sendResponse({
                status: "running",
                trackingEnabled,
                overlayBrightness,
                overlayShowDetails,
                defaultPlaybackSpeed
            });
        }

        if (message?.type === "apply-default-speed") {
            applyDefaultSpeedState(message.speed, { force: message.force === true });
            sendResponse({ status: "applied", defaultPlaybackSpeed });
        }
    });

    chrome.storage.local.get(
        [ENABLED_STORAGE_KEY, BRIGHTNESS_STORAGE_KEY, SHOW_DETAILS_STORAGE_KEY, DEFAULT_SPEED_STORAGE_KEY],
        ({ youtubeOverlayEnabled, youtubeOverlayBrightness, youtubeOverlayShowDetails, assistDefaultPlaybackSpeed }) => {
            trackingEnabled = youtubeOverlayEnabled !== false;
            applyBrightnessState(
                Number.isFinite(youtubeOverlayBrightness) ? youtubeOverlayBrightness : DEFAULT_BRIGHTNESS
            );
            applyShowDetailsState(youtubeOverlayShowDetails === true);
            defaultPlaybackSpeed = normalizePlaybackSpeed(assistDefaultPlaybackSpeed);
            scheduleOverlaySetupRetries();
        }
    );

    chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== "local") {
            return;
        }

        if (changes[ENABLED_STORAGE_KEY]) {
            applyTrackingEnabledState(changes[ENABLED_STORAGE_KEY].newValue !== false);
        }

        if (changes[BRIGHTNESS_STORAGE_KEY]) {
            applyBrightnessState(changes[BRIGHTNESS_STORAGE_KEY].newValue);
        }

        if (changes[SHOW_DETAILS_STORAGE_KEY]) {
            applyShowDetailsState(changes[SHOW_DETAILS_STORAGE_KEY].newValue === true);
        }

        if (changes[DEFAULT_SPEED_STORAGE_KEY]) {
            applyDefaultSpeedState(changes[DEFAULT_SPEED_STORAGE_KEY].newValue, { force: true });
        }

        if (changes[STATS_STORAGE_KEY]) {
            const nextStats = normalizeStats(changes[STATS_STORAGE_KEY].newValue);
            const todayKey = getTodayKey();
            totalSavedTodaySeconds = Number.isFinite(nextStats.dailySavedByDate[todayKey])
                ? nextStats.dailySavedByDate[todayKey]
                : totalSavedTodaySeconds;
            updateOverlay(currentVideo);
        }
    });

    document.addEventListener("yt-navigate-finish", () => {
        window.setTimeout(() => {
            handleWatchChange();
            if (window.location.pathname === "/watch") {
                scheduleOverlaySetupRetries();
            }
        }, 200);
    });

    window.addEventListener("popstate", () => {
        handleWatchChange();
    });

    window.addEventListener("pagehide", () => {
        flushPendingStats();
    });

    setInterval(() => {
        handleWatchChange();

        if (
            trackingEnabled &&
            window.location.pathname === "/watch" &&
            (!currentVideo || !getOverlay())
        ) {
            setupVideoOverlay();
        }
    }, 1000);
}
