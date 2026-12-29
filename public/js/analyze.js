/*
 * The script analyzer (/analyze/): charts a script file's channels over time, with
 * Plotly, and exports them as an image, with html2canvas.
 */

/* global Plotly, html2canvas -- the page loads them before this script */

import { DEFAULT_AM_MODE, amSwings, modeSpec, normalizeDepth, toNumber } from '/shared/am-modes.js';
import {
    CHANNEL_LIMITS,
    RAMP_STEPS_PER_SECOND,
    freqAfterSteps,
    honoursStopAtTarget,
    rampReached,
    volumeAfterSteps,
} from '/shared/limits.js';
import { readScript } from '/shared/script-reader.js';

// The largest and smallest of many numbers, or of none `floor`: Math.max(...values) ran
// out of stack on a long script
function largest(values, floor) {
    let max = floor;
    for (const value of values) if (value > max) max = value;
    return max;
}

function smallest(values, ceiling) {
    let min = ceiling;
    for (const value of values) if (value < min) min = value;
    return min;
}

// --- DOM Elements ---
const fileInput = document.getElementById('fileInput');
const fileInfo = document.getElementById('fileInfo');
const downloadChartButton = document.getElementById('downloadChartButton');
const mainContentDiv = document.getElementById('mainContent');
const plotArea = document.getElementById('plotArea');
const plotPlaceholder = document.getElementById('plotPlaceholder');
const plotDiv1 = document.getElementById('plot1');
const plotDiv2 = document.getElementById('plot2');
const plotDiv3 = document.getElementById('plot3');
const errorMessageDiv = document.getElementById('errorMessage');
const flavorTextOutputDiv = document.getElementById('flavorTextOutput');
const feedbackFormDiv = document.getElementById('feedbackForm');
const hfoTimeSectionDiv = document.getElementById('hfoTimeSection');
const hfoHourSelect = document.getElementById('hfoHour');
const hfoMinuteSelect = document.getElementById('hfoMinute');

// --- Global State ---
const PLACEHOLDER_TEXT = plotPlaceholder.textContent;
let processedData = null;
let rawMetadata = null;
let bottleEventTimesMs = [];
let totalDurationMs = 0;
let currentFilename = 'chart_export'; // Store the uploaded filename base
// Whether any step uses the second AM, to draw its lines: the analyzer does not plot the
// on/off cycle, so a script that only pulses has no second-AM lines to show
let scriptUsesAm2 = false;

// --- Event Listeners ---
fileInput.addEventListener('change', handleFileSelect);
downloadChartButton.addEventListener('click', handleExportClick);
// The charts take the page's theme, and are drawn again when it changes
document.addEventListener('themechange', () => {
    if (processedData) updateAllPlots();
});
feedbackFormDiv.addEventListener('change', (event) => {
    if (event.target.name === 'hfoExperience') {
        toggleHfoTimeSection(event.target.value === 'yes');
    }
});

// --- UI Helpers ---
function toggleHfoTimeSection(show) {
    /* ... same as before ... */
    if (show) {
        hfoTimeSectionDiv.classList.remove('hidden');
    } else {
        hfoTimeSectionDiv.classList.add('hidden');
    }
}

function populateTimeSelectors(durationMs) {
    /* ... same as before ... */
    const totalMinutes = Math.floor(durationMs / 60000);
    const totalHours = Math.floor(totalMinutes / 60);
    hfoHourSelect.innerHTML = '';
    for (let h = 0; h <= totalHours; h++) {
        const option = document.createElement('option');
        option.value = h;
        option.textContent = `${h} hr`;
        hfoHourSelect.appendChild(option);
    }
    hfoMinuteSelect.innerHTML = '';
    for (let m = 0; m < 60; m++) {
        const option = document.createElement('option');
        option.value = m;
        option.textContent = `${String(m).padStart(2, '0')} min`;
        hfoMinuteSelect.appendChild(option);
    }
}

// --- Error Handling ---
function showError(message) {
    /* ... same as before ... */
    errorMessageDiv.textContent = message;
    errorMessageDiv.classList.remove('hidden');
    clearPlots();
    flavorTextOutputDiv.classList.add('hidden');
    feedbackFormDiv.classList.add('hidden');
    plotPlaceholder.textContent = `Error: ${message}`;
    plotPlaceholder.classList.remove('hidden');
    plotPlaceholder.style.color = '#ef4444';
    currentFilename = 'chart_export'; // Reset filename on error
}

function clearError() {
    /* ... same as before ... */
    errorMessageDiv.textContent = '';
    errorMessageDiv.classList.add('hidden');
    if (!processedData) {
        plotPlaceholder.textContent = PLACEHOLDER_TEXT;
        plotPlaceholder.style.color = '';
    }
}

function clearPlots() {
    /* ... same as before ... */
    Plotly.purge(plotDiv1);
    Plotly.purge(plotDiv2);
    Plotly.purge(plotDiv3);
    // A purge takes the charts' handlers: their next draw adds them again
    for (const div of [plotDiv1, plotDiv2, plotDiv3]) zoomHandled.delete(div);
}

// --- File Handling ---
function handleFileSelect(event) {
    clearError();
    flavorTextOutputDiv.classList.add('hidden');
    feedbackFormDiv.classList.add('hidden');
    currentFilename = 'chart_export'; // Reset filename
    const file = event.target.files[0];
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.json')) {
        showError('Invalid file type. Please upload a JSON file.');
        fileInput.value = '';
        fileInfo.textContent = '';
        return;
    }

    // Store filename (without extension)
    currentFilename = file.name.replace(/\.json$/i, ''); // Remove .json extension
    fileInfo.textContent = `Selected: ${file.name} (${(file.size / 1024).toFixed(1)} KB)`;

    const reader = new FileReader();
    reader.onload = function (loaded) {
        try {
            const read = readScript(loaded.target.result);
            if (!read.ok) {
                processedData = null;
                rawMetadata = null;
                bottleEventTimesMs = [];
                totalDurationMs = 0;
                fileInfo.textContent = '';
                currentFilename = 'chart_export';
                showError(read.reason);
                return;
            }
            const rawData = read.script;
            console.log('Raw data loaded:', rawData);

            scriptUsesAm2 = false;
            try {
                ['left', 'right'].forEach((ch) => {
                    if (
                        rawData[ch] !== undefined && rawData[ch][0] !== undefined &&
                        rawData[ch][0]['stamp'] !== undefined
                    ) {
                        rawData[ch].forEach((step) => {
                            const msg = step['message'];
                            if (msg['amType2'] !== undefined && msg['amType2'] !== 'none') {
                                scriptUsesAm2 = true;
                            }
                        });
                    }
                });
            } catch (e) {
                if (window.console) console.log('Parse error: %o', e);
                showError(`Error parsing script file: ${e}`);
            }

            rawMetadata = read.meta || {};
            processedData = processAllChannels(rawData);
            bottleEventTimesMs = processBottleData(rawData);
            const maxTimeL = largest(processedData?.left?.timesMs || [], 0);
            const maxTimeR = largest(processedData?.right?.timesMs || [], 0);
            totalDurationMs = Math.max(maxTimeL, maxTimeR, 1);
            if (processedData) {
                plotPlaceholder.classList.add('hidden');
                updateAllPlots();
                const flavorText = generateFlavorText(processedData, bottleEventTimesMs, totalDurationMs);
                document.getElementById('flavorText').textContent = flavorText;
                flavorTextOutputDiv.classList.remove('hidden');
                populateTimeSelectors(totalDurationMs);
                feedbackFormDiv.classList.remove('hidden');
                toggleHfoTimeSection(document.querySelector('input[name="hfoExperience"]:checked')?.value === 'yes');
            } else {
                fileInfo.textContent = '';
                currentFilename = 'chart_export';
            } // Reset filename if processing fails
        } catch (error) {
            console.error('Error parsing JSON:', error);
            showError(`Error parsing JSON file: ${error.message}`);
            processedData = null;
            rawMetadata = null;
            bottleEventTimesMs = [];
            totalDurationMs = 0;
            fileInfo.textContent = '';
            currentFilename = 'chart_export';
        }
    };
    reader.onerror = function (e) {
        console.error('Error reading file:', e);
        showError('Error reading file.');
        processedData = null;
        rawMetadata = null;
        bottleEventTimesMs = [];
        totalDurationMs = 0;
        fileInfo.textContent = '';
        currentFilename = 'chart_export';
    };
    reader.readAsText(file);
}

// --- Export Function (using html2canvas) ---
function handleExportClick() {
    if (!processedData) {
        showError('Please upload data before exporting.');
        return;
    }
    if (typeof html2canvas === 'undefined') {
        showError('Export library (html2canvas) not loaded.');
        return;
    }
    console.log('Exporting view using html2canvas...');
    downloadChartButton.textContent = 'Saving...';
    downloadChartButton.disabled = true;
    const userName = document.getElementById('userName').value || 'N/A';
    const hfoExpRadio = document.querySelector('input[name="hfoExperience"]:checked');
    const hfoExp = hfoExpRadio ? hfoExpRadio.value : 'N/A';
    let hfoTimeStr = '';
    if (hfoExp === 'yes') {
        const hr = hfoHourSelect.value;
        const min = String(hfoMinuteSelect.value).padStart(2, '0');
        hfoTimeStr = ` at ${hr}h ${min}m`;
    }
    const ratingRadio = document.querySelector('input[name="rating"]:checked');
    const rating = ratingRadio ? `${ratingRadio.value}/5` : 'N/A';
    const feedbackText = `Feedback -> Name: ${userName} | Rating: ${rating} | HFO: ${hfoExp}${hfoTimeStr}`;
    console.log('Feedback collected for export:', feedbackText);
    const feedbackDiv = document.createElement('div');
    feedbackDiv.id = 'tempFeedbackDisplay';
    feedbackDiv.textContent = feedbackText;
    const cardContent = mainContentDiv.querySelector('.content');
    cardContent.appendChild(feedbackDiv);
    const elementToCapture = mainContentDiv;
    // Use the stored filename for the download
    const exportFilename = `${currentFilename}.png`;
    console.log(`Exporting as: ${exportFilename}`);

    html2canvas(elementToCapture, {
        allowTaint: false,
        useCORS: true,
        backgroundColor: getComputedStyle(cardContent).backgroundColor,
        scale: 1.5,
        onrendered(canvas) {
            console.log('Canvas rendered');
        },
    })
        .then(canvas => {
            const imageDataUrl = canvas.toDataURL('image/png');
            const downloadLink = document.createElement('a');
            downloadLink.href = imageDataUrl;
            downloadLink.download = exportFilename; // Use dynamic filename
            document.body.appendChild(downloadLink);
            downloadLink.click();
            document.body.removeChild(downloadLink);
            console.log('Export complete.');
        }).catch(err => {
            console.error('Error using html2canvas:', err);
            showError('Failed to capture view for export. See console for details.');
        }).finally(() => {
            if (cardContent.contains(feedbackDiv)) {
                cardContent.removeChild(feedbackDiv);
                console.log('Temporary feedback div removed.');
            }
            downloadChartButton.textContent = 'Save as PNG';
            downloadChartButton.disabled = false;
        });
}


// --- Data Processing ---
// The fields a step's AM swing is worked out from
const SWING_FIELDS = ['volume', 'amType', 'amDepth', 'amFreq', 'amType2', 'amDepth2', 'amFreq2'];

function processChannelData(events, channelLabel) {
    /* ... same as before ... */
    if (!Array.isArray(events)) {
        console.warn(`Expected an array for channel ${channelLabel}, got:`, events);
        return null;
    }
    const timesMs = [];
    const params = {
        freq: [],
        volume: [],
        rampTarget: [],
        rampRate: [],
        freqRampRate: [],
        active: [],
        stopAtTarget: [],
        amFreq: [],
        amDepth: [],
        amType: [],
        amFreq2: [],
        amDepth2: [],
        amType2: [],
        fmFreq: [],
        fmDepth: [],
        fmType: [],
    };
    // Worked out from each step, not read from its message: its AM mode, each AM's depth
    // as it plays, and each AM's swing on the level in volume points by that mode. A field
    // a step leaves out plays on at its last value, as on the player. And whether it names
    // its frequency ramp's rate: the player takes one left out as 0, a null as no change.
    const derived = {
        amMode: [],
        amPlayedDepth: [],
        amPlayedDepth2: [],
        amSwing: [],
        amSwing2: [],
        freqRampRateNamed: [],
    };
    const playing = {};
    events.forEach((event, idx) => {
        if (
            typeof event !== 'object' || event === null || typeof event.stamp !== 'number' ||
            typeof event.message !== 'object' || event.message === null
        ) {
            console.warn(`Skipping invalid event format in '${channelLabel}' at index ${idx}:`, event);
            return;
        }
        timesMs.push(event.stamp);
        const message = event.message;
        for (const key in params) {
            params[key].push(Object.hasOwn(message, key) ? message[key] : null);
        }
        for (const key of SWING_FIELDS) {
            if (Object.hasOwn(message, key)) playing[key] = message[key];
        }
        const mode = event.amMode ?? DEFAULT_AM_MODE;
        const volume = Math.min(
            CHANNEL_LIMITS.volume[1],
            Math.max(CHANNEL_LIMITS.volume[0], toNumber(playing.volume) ?? 0),
        );
        const [swing, swing2] = amSwings(
            mode,
            volume,
            { type: playing.amType, depth: normalizeDepth(mode, playing.amDepth), freq: playing.amFreq },
            { type: playing.amType2, depth: normalizeDepth(mode, playing.amDepth2), freq: playing.amFreq2 },
        );
        derived.amMode.push(mode);
        derived.amPlayedDepth.push(playing.amDepth ?? null);
        derived.amPlayedDepth2.push(playing.amDepth2 ?? null);
        derived.amSwing.push(swing);
        derived.amSwing2.push(swing2);
        derived.freqRampRateNamed.push(Object.hasOwn(message, 'freqRampRate'));
    });
    return timesMs.length > 0 ?
        {
            timesMs,
            params: { ...params, ...derived },
        } :
        null;
}

function processAllChannels(rawData) {
    /* ... same as before ... */
    if (typeof rawData !== 'object' || rawData === null) {
        showError('Invalid raw data structure: not an object.');
        return null;
    }
    try {
        const leftData = processChannelData(rawData.left, 'L');
        const rightData = processChannelData(rawData.right, 'R');
        if (!leftData && !rightData) return null;
        return {
            left: leftData || {
                timesMs: [],
                params: {},
            },
            right: rightData || {
                timesMs: [],
                params: {},
            },
        };
    } catch (error) {
        console.error('Error processing channel data:', error);
        showError(`Error processing data: ${error.message}`);
        return null;
    }
}

function processBottleData(rawData) {
    /* ... same as before ... */
    const bottleEvents = rawData?.bottle;
    if (!Array.isArray(bottleEvents)) {
        console.warn("No 'bottle' data found or it's not an array.");
        return [];
    }
    const bottleTimesMs = [];
    bottleEvents.forEach((event, idx) => {
        if (typeof event !== 'object' || event === null || typeof event.stamp !== 'number') {
            console.warn(`Skipping invalid bottle event format at index ${idx}:`, event);
            return;
        }
        bottleTimesMs.push(event.stamp);
    });
    return bottleTimesMs;
}


// --- Flavor Text Generation ---
function calculateAverage(arr) {
    /* ... same as before ... */
    if (!Array.isArray(arr)) return 0;
    const numbers = arr.filter(val => typeof val === 'number' && !isNaN(val));
    if (numbers.length === 0) return 0;
    const sum = numbers.reduce((acc, val) => acc + val, 0);
    return sum / numbers.length;
}

function calculateStdDev(arr) {
    /* ... same as before ... */
    if (!Array.isArray(arr)) return 0;
    const numbers = arr.filter(val => typeof val === 'number' && !isNaN(val));
    const n = numbers.length;
    if (n < 2) return 0;
    const mean = calculateAverage(numbers);
    const variance = numbers.reduce((acc, val) => acc + Math.pow(val - mean, 2), 0) / (n - 1);
    return Math.sqrt(variance);
}

function getValuesInRange(timesMs, values, startMs, endMs) {
    /* ... same as before ... */
    if (!Array.isArray(timesMs) || !Array.isArray(values)) {
        return [];
    }
    return values.filter((_, i) => timesMs[i] >= startMs && timesMs[i] <= endMs && typeof values[i] === 'number');
}

function getCombinedValuesInRange(pData, paramKey, startMs, endMs) {
    /* ... same as before ... */
    const timesL = pData.left?.timesMs || [];
    const valuesL = pData.left?.params?.[paramKey] || [];
    const timesR = pData.right?.timesMs || [];
    const valuesR = pData.right?.params?.[paramKey] || [];
    const combinedValues = [];
    valuesL.forEach((val, i) => {
        if (timesL[i] >= startMs && timesL[i] <= endMs && typeof val === 'number') {
            combinedValues.push(val);
        }
    });
    valuesR.forEach((val, i) => {
        if (timesR[i] >= startMs && timesR[i] <= endMs && typeof val === 'number') {
            combinedValues.push(val);
        }
    });
    return combinedValues;
}

function generateFlavorText(pData, bottleTimes, durationMs) {
    /* ... Updated session length logic ... */
    const summary = [];
    const durationMinutes = durationMs / 60000;
    const fifteenMinutesMs = 15 * 60 * 1000;
    const tenMinutesMs = 10 * 60 * 1000;
    const endStartTimeMs = durationMs - fifteenMinutesMs;
    const allVolumes = [...(pData.left?.params?.volume || []), ...(pData.right?.params?.volume || [])];
    const allRampRates = [...(pData.left?.params?.rampRate || []), ...(pData.right?.params?.rampRate || [])];
    // Each channel's AM swing at each of its steps, by its size: both AMs' together, the
    // most they move the level when their waves line up
    const amSwingSamples = [];
    for (const channel of [pData.left, pData.right]) {
        const swings2 = channel?.params?.amSwing2 || [];
        (channel?.params?.amSwing || []).forEach((swing, i) => {
            const size = Math.abs(swing) + Math.abs(swings2[i] ?? 0);
            if (Number.isFinite(size)) amSwingSamples.push({ time: channel.timesMs[i], size });
        });
    }
    // 1. Session Length (UPDATED Categories)
    if (durationMinutes > 180) {
        summary.push('An ultra long session');
    }
    else if (durationMinutes > 90) {
        summary.push('A long session');
    }
    else if (durationMinutes > 60) {
        summary.push('A medium length session');
    }
    else if (durationMinutes > 30) {
        summary.push('A short session');
    }
    else {
        summary.push('A teaser session');
    }

    // Warmup Analysis
    const warmupVolThreshold = 5;
    const warmupFreqThreshold = 50;
    let warmupDetected = false;
    const warmup15mVols = getCombinedValuesInRange(pData, 'volume', 0, fifteenMinutesMs);
    const warmup15mFreqs = getCombinedValuesInRange(pData, 'freq', 0, fifteenMinutesMs);
    const stdDevVol15m = calculateStdDev(warmup15mVols);
    const stdDevFreq15m = calculateStdDev(warmup15mFreqs);

    if (
        warmup15mVols.length > 1 && warmup15mFreqs.length > 1 && stdDevVol15m < warmupVolThreshold &&
        stdDevFreq15m < warmupFreqThreshold
    ) {
        summary.push('which included a long warmup period (over 15 minutes)');
        warmupDetected = true;
    }

    if (!warmupDetected) {
        const warmup10mVols = getCombinedValuesInRange(pData, 'volume', 0, tenMinutesMs);
        const warmup10mFreqs = getCombinedValuesInRange(pData, 'freq', 0, tenMinutesMs);
        const stdDevVol10m = calculateStdDev(warmup10mVols);
        const stdDevFreq10m = calculateStdDev(warmup10mFreqs);
        if (
            warmup10mVols.length > 1 && warmup10mFreqs.length > 1 && stdDevVol10m < warmupVolThreshold &&
            stdDevFreq10m < warmupFreqThreshold
        ) {
            summary.push('starting with a short warmup (around 10 minutes)');
        }
    }

    // Rest of logic...
    const slowRampsUsed = allRampRates.some(rate => rate >= 0.1 && rate <= 0.5);
    if (slowRampsUsed) {
        summary.push('with some slow ramps');
    }

    const validVolumes = allVolumes.filter(v => typeof v === 'number');
    const maxVolume = largest(validVolumes, 0);
    let powerLevelDesc = '';
    if (maxVolume > 70) {
        powerLevelDesc = `reaching high power levels (up to ${maxVolume.toFixed(0)}%)`;
    }
    else if (maxVolume > 40) {
        powerLevelDesc = `reaching medium power levels (up to ${maxVolume.toFixed(0)}%)`;
    }
    else if (maxVolume > 0) {
        powerLevelDesc = `staying at lower power levels (max ${maxVolume.toFixed(0)}%)`;
    }

    if (powerLevelDesc) {
        summary.push(powerLevelDesc);
    }

    const endVolumesL = getValuesInRange(pData.left?.timesMs, pData.left?.params?.volume, endStartTimeMs, durationMs);
    const endVolumesR = getValuesInRange(pData.right?.timesMs, pData.right?.params?.volume, endStartTimeMs, durationMs);
    const avgEndVolume = calculateAverage([...endVolumesL, ...endVolumesR]);

    if (avgEndVolume > 70) {
        summary.push('finishing strong with high signals towards the end');
    } else if (avgEndVolume > 40) {
        summary.push('maintaining moderate signals towards the end');
    } else {
        summary.push('easing off towards the end');
    }

    const midPointMs = durationMs / 2;
    const firstHalfAmDepths = amSwingSamples.filter((s) => s.time <= midPointMs).map((s) => s.size);
    const secondHalfAmDepths = amSwingSamples.filter((s) => s.time > midPointMs).map((s) => s.size);
    const avgFirstHalfDepth = calculateAverage(firstHalfAmDepths);
    const avgSecondHalfDepth = calculateAverage(secondHalfAmDepths);
    if (avgSecondHalfDepth > avgFirstHalfDepth * 1.1) {
        summary.push('It felt like it got deeper as it went on');
    } else if (avgFirstHalfDepth > avgSecondHalfDepth * 1.1) {
        summary.push('The depth seemed to ease off over time');
    } else if (avgFirstHalfDepth > 0 || avgSecondHalfDepth > 0) {
        const avgOverallDepth = calculateAverage([...firstHalfAmDepths, ...secondHalfAmDepths]);
        // A Fixed depth of 30's swing, where the depth was judged before it was a swing
        if (avgOverallDepth > 30 * Math.SQRT1_2) {
            summary.push('The depth remained fairly consistent');
        }
    }

    const promptCount = bottleTimes.length;
    if (promptCount === 0) {
        summary.push('No poppers prompts were used');
    } else {
        const avgIntervalMs = durationMs / promptCount;
        const fifteenMinMs = 15 * 60 * 1000;
        const tenMinMs = 10 * 60 * 1000;
        if (avgIntervalMs >= fifteenMinMs) summary.push('There were a few poppers prompts');
        else if (avgIntervalMs >= tenMinMs) summary.push('A moderate amount of poppers prompts occurred');
        else summary.push('Poppers prompts were used heavily');
    }
    const endTimesL = (pData.left?.timesMs || []).filter(t => t >= endStartTimeMs);
    const endTimesR = (pData.right?.timesMs || []).filter(t => t >= endStartTimeMs);
    const endVolsL = (pData.left?.params?.volume || []).filter((_, i) =>
        (pData.left?.timesMs || [])[i] >= endStartTimeMs
    );
    const endVolsR = (pData.right?.params?.volume || []).filter((_, i) =>
        (pData.right?.timesMs || [])[i] >= endStartTimeMs
    );
    const endEvents = [];
    endTimesL.forEach((t, i) => endEvents.push({
        time: t,
        volume: endVolsL[i],
    }));
    endTimesR.forEach((t, i) => endEvents.push({
        time: t,
        volume: endVolsR[i],
    }));
    endEvents.sort((a, b) => a.time - b.time);
    let directionChanges = 0;
    let lastDirection = 0;
    for (let i = 1; i < endEvents.length; i++) {
        const currentVol = endEvents[i].volume;
        const prevVol = endEvents[i - 1].volume;
        if (typeof currentVol !== 'number' || typeof prevVol !== 'number') continue;
        const currentDirection = Math.sign(currentVol - prevVol);
        if (currentDirection !== 0 && lastDirection !== 0 && currentDirection !== lastDirection) {
            directionChanges++;
        }
        if (currentDirection !== 0) {
            lastDirection = currentDirection;
        }
    }
    if (directionChanges > 4) {
        summary.push('Things got pretty wild towards the end with volume changes');
    } else if (directionChanges > 1) {
        summary.push('There were some fluctuations near the finish');
    } else {
        const firstEndVol = endEvents.find(e => typeof e.volume === 'number')?.volume;
        const lastEndVol = [...endEvents].reverse().find(e => typeof e.volume === 'number')?.volume;
        if (typeof firstEndVol === 'number' && typeof lastEndVol === 'number' && lastEndVol > firstEndVol * 1.1) {
            summary.push('There was a mild build-up towards the end');
        }
    }
    return `${summary.join('. ')}.`;
}


// --- Plotting ---

// --- Time Formatting Helpers ---
function formatMsToHMS(milliseconds) {
    /* ... same as before ... */
    try {
        const seconds = Math.max(0, Number(milliseconds)) / 1000;
        const totalSeconds = Math.floor(seconds);
        const hours = Math.floor(totalSeconds / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const secs = totalSeconds % 60;
        return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    } catch {
        return 'Invalid Time';
    }
}

function formatMsToHM(milliseconds) {
    /* ... same as before ... */
    try {
        const secondsInt = Math.max(0, Math.floor(Number(milliseconds) / 1000));
        const totalMinutes = Math.floor(secondsInt / 60);
        const hours = Math.floor(totalMinutes / 60);
        const minutes = totalMinutes % 60;
        if (hours > 0) {
            return `${hours}h ${minutes}m`;
        }
        return `${minutes}m`;
    } catch {
        return 'Invalid';
    }
}

function getXAxisTitle() {
    return 'Time (Hours & Minutes)';
}


// The page's theme: the dark stylesheet's media, as themes.js sets it
function isDarkTheme() {
    const sheet = document.getElementById('darkmode-stylesheet');
    return sheet ? window.matchMedia(sheet.media).matches : false;
}

// Left in the left channel's blues, right in the right's greens, the modulation
// frequencies in red and yellow: as they were on the dark page, a shade deeper on the
// light one so they read on white. The frame in the card's colours.
function chartColors() {
    if (isDarkTheme()) {
        return {
            freq_l: '#00AEEF',
            targ_l: '#38BDF8',
            vol_l: '#67E8F9',
            amdepth_l: '#00AEEF',
            amdepth2_l: '#00AEEF',
            fmdepth_l: '#00AEEF',
            freq_r: '#A5CD39',
            targ_r: '#BEF264',
            vol_r: '#84CC16',
            amdepth_r: '#A5CD39',
            amdepth2_r: '#A5CD39',
            fmdepth_r: '#A5CD39',
            amfreq_l_red: '#dd0000',
            amfreq2_l_red: '#dd0000',
            fmfreq_l_red: '#dd0000',
            amfreq_r_yellow: '#FFFF00',
            amfreq2_r_yellow: '#FFFF00',
            fmfreq_r_yellow: '#FFFF00',
            paper_bgcolor: '#404040',
            plot_bgcolor: '#151515',
            legend_bgcolor: 'rgba(48, 48, 48, 0.7)',
            font_color: '#ccc',
            grid_color: '#444',
            line_color: '#555',
            tick_color: '#ccc',
            bottle_marker_fill: '#FFFF00',
            bottle_marker_line: '#FF0000',
        };
    }
    return {
        freq_l: '#0277BD',
        targ_l: '#039BE5',
        vol_l: '#4FC3F7',
        amdepth_l: '#0277BD',
        amdepth2_l: '#0277BD',
        fmdepth_l: '#0277BD',
        freq_r: '#558B2F',
        targ_r: '#7CB342',
        vol_r: '#9CCC65',
        amdepth_r: '#558B2F',
        amdepth2_r: '#558B2F',
        fmdepth_r: '#558B2F',
        amfreq_l_red: '#D32F2F',
        amfreq2_l_red: '#D32F2F',
        fmfreq_l_red: '#D32F2F',
        amfreq_r_yellow: '#F9A825',
        amfreq2_r_yellow: '#F9A825',
        fmfreq_r_yellow: '#F9A825',
        paper_bgcolor: '#FFFFFF',
        plot_bgcolor: '#F7F9FA',
        legend_bgcolor: 'rgba(255, 255, 255, 0.8)',
        font_color: '#444',
        grid_color: '#E3E6E8',
        line_color: '#BDBDBD',
        tick_color: '#555',
        bottle_marker_fill: '#FFD600',
        bottle_marker_line: '#D32F2F',
    };
}

// Each chart as wide as the card, and again when the window resizes
const PLOT_CONFIG = { responsive: true, displaylogo: false };

// An axis from the lowest value to the highest, taking in zero, with a tenth to spare; a
// unit's span when every value is zero
function signedRange(values) {
    const numbers = values.map(toNumber).filter((n) => n !== null);
    const low = Math.min(0, smallest(numbers, 0));
    const high = largest(numbers, 0);
    return low === high ? [0, 1] : [low * 1.1, high * 1.1];
}

// A time on the charts' axis: the offset from the start, as a date with no timezone.
// Plotly 1.x shows epoch milliseconds in the viewer's own timezone, so 0 read as 19:00
// in New York; a naive date it shows as written. Past 24 hours the hours wrap.
function axisTime(ms) {
    return new Date(ms).toISOString().slice(0, 23).replace('T', ' ');
}

// A time on the axis back to milliseconds from the start: Plotly gives a zoom's range as
// naive times, perhaps with more or fewer digits than axisTime writes
function fromAxisTime(value) {
    if (typeof value === 'number') return value;
    const ms = Date.parse(`${String(value).replace(' ', 'T')}Z`);
    return Number.isFinite(ms) ? ms : null;
}

// Each chart's traces as drawn before they were put on the time axis, for a zoom to put
// them on it again with points every five-hundredth of what it shows
const timelines = new Map();
// The charts listening for zooms
const zoomHandled = new Set();

function drawTimeline(div, traces, layout, endMs) {
    timelines.set(div, { traces, endMs, shown: [0, endMs] });
    Plotly.react(div, asTimeline(traces.map((trace) => ({ ...trace })), endMs), layout, PLOT_CONFIG);
    if (typeof div.on === 'function' && !zoomHandled.has(div)) {
        zoomHandled.add(div);
        div.on('plotly_relayout', () => zoomTimeline(div));
    }
}

function zoomTimeline(div) {
    const timeline = timelines.get(div);
    if (!timeline) return;
    const range = (div.layout?.xaxis?.range || []).map(fromAxisTime);
    const shown = range.length === 2 && range.every((ms) => ms !== null) && range[0] < range[1]
        ? range
        : [0, timeline.endMs];
    if (timeline.shown && timeline.shown[0] === shown[0] && timeline.shown[1] === shown[1]) return;
    timeline.shown = shown;
    const traces = asTimeline(timeline.traces.map((trace) => ({ ...trace })), timeline.endMs, shown);
    Plotly.react(div, traces, div.layout, PLOT_CONFIG);
}

// Every line drawn as held steps, unless it draws its own shape, on the time axis. Plotly's
// hover shows each line's nearest point, and in a unified hover only the lines with a point
// at the time it picks: on lines with points minutes apart it showed the next step's values,
// or left channels out. So every line in a chart gets a point at every time another has
// one, and every five-hundredth of the time shown, with the value playing there: on a held
// step, the last point's; on a slope, between the points either side.
function asTimeline(traces, endMs, [fromMs, toMs] = [0, endMs]) {
    const low = Math.max(0, fromMs);
    const high = Math.min(endMs, toMs);
    const every = Math.max(100, (high - low) / 500);
    const times = new Set();
    for (let n = 0; low + n * every < high; n++) times.add(Math.round(low + n * every));
    for (const trace of traces) for (const ms of trace.x) if (Number.isFinite(ms)) times.add(ms);
    const sorted = [...times].sort((a, b) => a - b);
    for (const trace of traces) {
        const inOrder = trace.x.every((ms, i) => i === 0 || ms >= trace.x[i - 1]);
        if (trace.mode === 'lines') trace.line = { shape: 'hv', ...trace.line };
        if (trace.mode === 'lines' && inOrder) {
            const linear = trace.line.shape === 'linear';
            const { x: xs, y: ys } = trace;
            const x = [];
            const y = [];
            const customdata = trace.customdata ? [] : undefined;
            const add = (ms, value, i) => {
                x.push(ms);
                y.push(value);
                customdata?.push(trace.customdata[i]);
            };
            let next = 0;
            for (const ms of sorted) {
                if (next < xs.length && xs[next] === ms) {
                    for (; next < xs.length && xs[next] === ms; next++) add(ms, ys[next], next);
                    continue;
                }
                if (next === 0) continue;
                const last = next - 1;
                const between = linear && next < xs.length && ys[last] !== null && ys[next] !== null;
                const value = between
                    ? ys[last] + (ys[next] - ys[last]) * (ms - xs[last]) / (xs[next] - xs[last])
                    : ys[last];
                add(ms, value, last);
            }
            trace.x = x;
            trace.y = y;
            if (customdata) trace.customdata = customdata;
        }
        trace.x = trace.x.map(axisTime);
    }
    return traces;
}

const clampTo = (value, [min, max]) => Math.min(max, Math.max(min, value));
// The steps a ramp takes to cover a distance, a float hair under a whole step counted whole
const stepsToCover = (distance, perStep) => Math.ceil(distance / perStep - 1e-9);

// A channel's volume and frequency as they play: each step's values held until the next,
// its ramps slopes as the player steps them, to their target or bound and held there.
// As on the player, a step that leaves out its volume, frequency, ramp rate or target
// plays on with the last (a ramp that has reached its target has none left); values are
// held to their ranges; a stop step stops the channel and changes nothing else; a step
// that stops at its target (naming its volume and target) stops there, with its
// frequency ramp. The last step plays to the end of the session.
function playedLines(timesMs, params, endMs) {
    const volume = { x: [], y: [] };
    const freq = { x: [], y: [] };
    const push = (line, x, y) => {
        line.x.push(x);
        line.y.push(y);
    };
    const stepMs = 1000 / RAMP_STEPS_PER_SECOND;
    const playing = { volume: null, freq: null, rate: 0, target: null, freqRate: 0, sounding: false };
    // A field as the player reads it, with parseFloat; one it cannot read, or a null, it
    // puts back as it was
    const given = (key, i) => {
        const value = parseFloat(params[key][i]);
        return Number.isFinite(value) ? value : null;
    };
    // The step of the player's ramp, from 1, at which it calls the target reached: the
    // first within its 0.0005, sought by halves, as a rate may be vanishingly small. No
    // further than `cap`, past the step's end: a search into the quadrillions of steps
    // lost count of them and never ended.
    const reachedAtStep = (from, target, rate, cap) => {
        let low = 1;
        let high = Math.max(1, Math.min(cap, stepsToCover(Math.abs(target - from), rate / RAMP_STEPS_PER_SECOND)));
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (rampReached(volumeAfterSteps(from, target, rate, mid), target)) high = mid;
            else low = mid + 1;
        }
        return low;
    };

    timesMs.forEach((start, i) => {
        const end = Math.max(start, i + 1 < timesMs.length ? timesMs[i + 1] : endMs);
        const steps = Math.floor((end - start) / stepMs);
        // A held value, a slope's points, and where the step ends
        const hold = (line, value, from = start) => {
            push(line, from, value);
            if (end > from) push(line, end, value);
        };
        // The player's steps along a ramp are even but for the last, which a target or a
        // bound may cut short
        const slope = (line, after, until) => {
            push(line, start, after(0));
            if (until > 1) push(line, start + (until - 1) * stepMs, after(until - 1));
            if (until > 0) push(line, start + until * stepMs, after(until));
        };

        if (params.active[i] === false) {
            playing.sounding = false;
            hold(volume, 0);
            hold(freq, playing.freq);
            return;
        }
        if (given('volume', i) !== null) playing.volume = clampTo(given('volume', i), CHANNEL_LIMITS.volume);
        if (given('freq', i) !== null) playing.freq = clampTo(given('freq', i), CHANNEL_LIMITS.freq);
        if (given('rampRate', i) !== null) playing.rate = clampTo(given('rampRate', i), CHANNEL_LIMITS.rampRate);
        if (given('rampTarget', i) !== null) {
            playing.target = clampTo(given('rampTarget', i), CHANNEL_LIMITS.rampTarget);
        }
        if (!params.freqRampRateNamed[i]) playing.freqRate = 0;
        else if (given('freqRampRate', i) !== null) {
            playing.freqRate = clampTo(given('freqRampRate', i), CHANNEL_LIMITS.freqRampRate);
        }
        const freqRate = playing.freqRate;
        const stops = honoursStopAtTarget({
            stopAtTarget: params.stopAtTarget[i],
            volume: params.volume[i],
            rampTarget: params.rampTarget[i],
        });
        const wasSounding = playing.sounding;
        playing.sounding = true;

        // The step of the volume's ramp at which the channel stops, if it does
        let stopStep = null;
        const from = playing.volume;
        const { rate, target } = playing;
        if (from === null) {
            hold(volume, null);
        } else if (rate > 0 && target !== null) {
            const after = (n) => volumeAfterSteps(from, target, rate, n);
            const reached = reachedAtStep(from, target, rate, steps + 1);
            if (reached <= steps) {
                slope(volume, after, reached);
                // Where the step that reached the target left the volume, within its 0.0005
                playing.volume = after(reached);
                playing.rate = 0;
                const reachedAt = start + reached * stepMs;
                if (stops) {
                    stopStep = reached;
                    hold(volume, 0, reachedAt);
                } else if (end > reachedAt) {
                    push(volume, end, playing.volume);
                }
            } else {
                slope(volume, after, steps);
                playing.volume = after(steps);
                if (end > start + steps * stepMs) push(volume, end, playing.volume);
            }
        } else if (stops && target !== null && rampReached(from, target)) {
            // At its target with no ramp to run: a silent channel is not started, a
            // playing one stops a step on, unless the next step comes first
            stopStep = wasSounding ? 1 : 0;
            if (stopStep > steps) {
                stopStep = null;
                hold(volume, from);
            } else {
                if (stopStep) {
                    push(volume, start, from);
                    push(volume, start + stepMs, from);
                }
                hold(volume, 0, start + stopStep * stepMs);
            }
        } else {
            hold(volume, from);
        }
        if (stopStep !== null) playing.sounding = false;

        if (playing.freq === null) {
            hold(freq, null);
            return;
        }
        // A stop before the ramp's first step leaves the frequency as it was; a fade that
        // stops the channel ends its frequency ramp with it, a step short
        const freqSteps = stopStep === null ? steps : Math.min(steps, Math.max(0, stopStep - 1));
        const fromFreq = playing.freq;
        if (freqRate !== 0 && freqSteps > 0) {
            const bound = CHANNEL_LIMITS.freq[freqRate > 0 ? 1 : 0];
            const after = (n) => clampTo(freqAfterSteps(fromFreq, freqRate, n), CHANNEL_LIMITS.freq);
            const toBound = stepsToCover(Math.abs(bound - fromFreq), Math.abs(freqRate));
            const until = Math.min(toBound, freqSteps);
            slope(freq, after, until);
            playing.freq = after(until);
            // The player's ramp ends, its rate set to 0, on the step that would pass the bound:
            // the one that reaches it, or the next if that lands on it exactly
            const passes = freqAfterSteps(fromFreq, freqRate, toBound) === bound ? toBound + 1 : toBound;
            if (passes <= freqSteps) playing.freqRate = 0;
            if (end > start + until * stepMs) push(freq, end, playing.freq);
        } else {
            hold(freq, fromFreq);
        }
    });
    return { volume, freq };
}

// A step between ticks of about a fifth of max, from 1, 2 or 5 times a power of ten
function tickStep(max) {
    const rough = max / 5;
    const magnitude = 10 ** Math.floor(Math.log10(rough));
    const normal = rough / magnitude;
    return (normal < 1.5 ? 1 : normal < 3 ? 2 : normal < 7 ? 5 : 10) * magnitude;
}

// A left-hand axis spanning its values, and a right-hand one whose zero is level with
// its zero: the right-hand values are never negative, so it is labelled from 0 up. A
// left-hand axis with nothing above zero is given as much above as below, so the
// right-hand lines have room.
function pairedAxes(leftValues, rightValues) {
    let left = signedRange(leftValues);
    if (left[1] <= 0) left = [left[0], -left[0]];
    const top = largest(rightValues.map(toNumber).filter((n) => n !== null), 0) * 1.1 || 1;
    const ratio = left[0] / left[1];
    if (ratio >= 0) return { left, right: { range: [0, top] } };
    const step = tickStep(top);
    // A top too small for a step to be told from zero is left to Plotly to tick
    if (!(step > 0) || !Number.isFinite(step)) return { left, right: { range: [ratio * top, top] } };
    const tickvals = [];
    for (let i = 0; i * step <= top; i++) tickvals.push(Number((i * step).toPrecision(12)));
    return { left, right: { range: [ratio * top, top], tickmode: 'array', tickvals } };
}

// An AM's hover: the depth as written, on the step or the last that set it, and the mode it plays in
const DEPTH_HOVER = '(depth %{customdata[0]}, %{customdata[1]})';
function depthHover(params, depthKey) {
    return params[depthKey].map((depth, i) => [depth ?? 'none', modeSpec(params.amMode[i])?.label ?? params.amMode[i]]);
}

function updateAllPlots() {
    /* ... Plotting logic remains the same ... */
    if (!processedData || totalDurationMs <= 0) {
        console.warn('No processed data available or zero duration.');
        return;
    }
    const meta = rawMetadata || {};
    const driverName = meta.driverName || 'Unknown Driver';
    const comments = meta.driverComments || 'No Comments';
    const durationStr = formatMsToHMS(totalDurationMs);
    const scriptVersion = meta.version || 1;
    // On a phone's narrow chart the subtitle takes two lines, or it is cut off at both ends
    const narrow = plotArea.clientWidth < 640;
    const titlePrefix = [`Duration: ${durationStr}`, `${driverName} - ${comments}, Version ${scriptVersion}`]
        .join(narrow ? '<br>' : ' | ');
    const plotColors = chartColors();
    const tenMinutesInMs = 10 * 60 * 1000;
    const tickVals = [];
    const tickText = [];
    for (let ms = tenMinutesInMs; ms <= totalDurationMs; ms += tenMinutesInMs) {
        tickVals.push(ms);
        tickText.push(formatMsToHM(ms));
    }
    // The site's font, as the rest of the page
    const systemFontStack = 'Cabin, sans-serif';
    const baseLayout = {
        xaxis: {
            title: {
                text: getXAxisTitle(),
                font: {
                    color: plotColors.font_color,
                    family: systemFontStack,
                },
            },
            type: 'date',
            range: [axisTime(0), axisTime(totalDurationMs)],
            tickmode: 'array',
            tickvals: tickVals.map(axisTime),
            hoverformat: '%H:%M:%S',
            ticktext: tickText,
            gridcolor: plotColors.grid_color,
            linecolor: plotColors.line_color,
            zerolinecolor: plotColors.line_color,
            tickfont: {
                color: plotColors.tick_color,
                family: systemFontStack,
            },
        },
        legend: {
            x: 0.01,
            y: 0.99,
            font: {
                color: plotColors.font_color,
                family: systemFontStack,
            },
            bgcolor: plotColors.legend_bgcolor,
            bordercolor: plotColors.line_color,
        },
        margin: {
            l: 60,
            r: 60,
            t: narrow ? 100 : 80,
            b: 50,
        },
        hovermode: 'x unified',
        paper_bgcolor: plotColors.paper_bgcolor,
        plot_bgcolor: plotColors.plot_bgcolor,
        font: {
            color: plotColors.font_color,
            family: systemFontStack,
        },
    };
    // Each channel's volume and frequency as they play, ramps included
    const lines = {};
    for (const side of ['left', 'right']) {
        const channel = processedData[side];
        if (channel?.timesMs?.length > 0) {
            lines[side] = playedLines(channel.timesMs, channel.params, totalDurationMs);
        }
    }
    // Plot 1
    const traces1 = [];
    if (processedData.left?.timesMs?.length > 0) {
        traces1.push({
            ...lines.left.freq,
            name: 'AP Freq L',
            yaxis: 'y1',
            mode: 'lines',
            line: {
                color: plotColors.freq_l,
                width: 1,
                shape: 'linear',
            },
            hovertemplate: `<b>Time:</b> %{x|%H:%M:%S}<br><b>AP Freq L:</b> %{y:.2f}<extra></extra>`,
        });
        traces1.push({
            ...lines.left.volume,
            name: 'Volume Left',
            yaxis: 'y2',
            mode: 'lines',
            line: {
                color: plotColors.vol_l,
                width: 3,
                shape: 'linear',
            },
            hovertemplate: `<b>Time:</b> %{x|%H:%M:%S}<br><b>Volume L:</b> %{y:.2f}<extra></extra>`,
        });
    }
    if (processedData.right?.timesMs?.length > 0) {
        traces1.push({
            ...lines.right.freq,
            name: 'AP Freq R',
            yaxis: 'y1',
            mode: 'lines',
            line: {
                color: plotColors.freq_r,
                width: 1,
                shape: 'linear',
            },
            hovertemplate: `<b>Time:</b> %{x|%H:%M:%S}<br><b>AP Freq R:</b> %{y:.2f}<extra></extra>`,
        });
        traces1.push({
            ...lines.right.volume,
            name: 'Volume Right',
            yaxis: 'y2',
            mode: 'lines',
            line: {
                color: plotColors.vol_r,
                width: 3,
                shape: 'linear',
            },
            hovertemplate: `<b>Time:</b> %{x|%H:%M:%S}<br><b>Volume R:</b> %{y:.2f}<extra></extra>`,
        });
    }
    if (bottleEventTimesMs?.length > 0) {
        traces1.push({
            x: bottleEventTimesMs,
            y: Array(bottleEventTimesMs.length).fill(0),
            mode: 'markers',
            name: 'Poppers Prompts',
            marker: {
                symbol: 'triangle-up',
                color: plotColors.bottle_marker_fill,
                size: 18,
                line: {
                    color: plotColors.bottle_marker_line,
                    width: 2,
                },
            },
            yaxis: 'y1',
            hovertemplate: `<b>Poppers Prompts</b><br>Time: %{x|%H:%M:%S}<extra></extra>`,
            showlegend: true,
        });
    }

    const pData = processedData;
    const maxAPFreq = largest([...(lines.left?.freq.y || []), ...(lines.right?.freq.y || [])], -Infinity);
    const amAxes = pairedAxes([
        ...(pData.left?.params?.amSwing || []),
        ...(pData.right?.params?.amSwing || []),
        ...(pData.left?.params?.amSwing2 || []),
        ...(pData.right?.params?.amSwing2 || []),
    ], [
        ...(pData.left?.params?.amFreq || []),
        ...(pData.right?.params?.amFreq || []),
        ...(pData.left?.params?.amFreq2 || []),
        ...(pData.right?.params?.amFreq2 || []),
    ]);
    const fmAxes = pairedAxes(
        [...(pData.left?.params?.fmDepth || []), ...(pData.right?.params?.fmDepth || [])],
        [...(pData.left?.params?.fmFreq || []), ...(pData.right?.params?.fmFreq || [])],
    );

    const layout1 = {
        ...baseLayout,
        title: {
            text: `<b>Basic Parameters</b><br>${titlePrefix}`,
            font: {
                color: plotColors.font_color,
                family: systemFontStack,
            },
        },
        yaxis: {
            title: {
                text: 'AP Freq',
                font: {
                    color: plotColors.font_color,
                    family: systemFontStack,
                },
            },
            range: [0, maxAPFreq * 1.1],
            gridcolor: plotColors.grid_color,
            linecolor: plotColors.line_color,
            zerolinecolor: plotColors.line_color,
            tickfont: {
                color: plotColors.tick_color,
                family: systemFontStack,
            },
        },
        yaxis2: {
            title: {
                text: 'Volume',
                font: {
                    color: plotColors.font_color,
                    family: systemFontStack,
                },
            },
            overlaying: 'y',
            side: 'right',
            range: [0, 105],
            gridcolor: plotColors.grid_color,
            linecolor: plotColors.line_color,
            zerolinecolor: plotColors.line_color,
            tickfont: {
                color: plotColors.tick_color,
                family: systemFontStack,
            },
        },
    };
    drawTimeline(plotDiv1, traces1, layout1, totalDurationMs);
    // Plot 2
    const traces2 = [];
    if (processedData.left?.timesMs?.length > 0) {
        traces2.push({
            x: processedData.left.timesMs,
            y: processedData.left.params.amSwing,
            customdata: depthHover(processedData.left.params, 'amPlayedDepth'),
            name: 'AM Swing L',
            yaxis: 'y1',
            mode: 'lines',
            line: {
                color: plotColors.amdepth_l,
            },
            hovertemplate:
                `<b>Time:</b> %{x|%H:%M:%S}<br><b>AM Swing L:</b> %{y:.1f} points ${DEPTH_HOVER}<extra></extra>`,
        });
        traces2.push({
            x: processedData.left.timesMs,
            y: processedData.left.params.amFreq,
            name: 'AM Freq L',
            yaxis: 'y2',
            mode: 'lines',
            line: {
                color: plotColors.amfreq_l_red,
                width: 1,
            },
            hovertemplate: `<b>Time:</b> %{x|%H:%M:%S}<br><b>AM Freq L:</b> %{y:.2f}<extra></extra>`,
        });
        console.log('PD %o', processedData);

        if (scriptUsesAm2 && processedData.left.params.amDepth2.filter((d) => d !== null).length > 0) {
            traces2.push({
                x: processedData.left.timesMs,
                y: processedData.left.params.amSwing2,
                customdata: depthHover(processedData.left.params, 'amPlayedDepth2'),
                name: 'AM Swing 2 L',
                yaxis: 'y1',
                mode: 'lines',
                line: {
                    color: plotColors.amdepth2_l,
                },
                hovertemplate:
                    `<b>Time:</b> %{x|%H:%M:%S}<br><b>AM Swing 2 L:</b> %{y:.1f} points ${DEPTH_HOVER}<extra></extra>`,
            });
            traces2.push({
                x: processedData.left.timesMs,
                y: processedData.left.params.amFreq2,
                name: 'AM Freq 2 L',
                yaxis: 'y2',
                mode: 'lines',
                line: {
                    color: plotColors.amfreq2_l_red,
                    width: 1,
                },
                hovertemplate: `<b>Time:</b> %{x|%H:%M:%S}<br><b>AM Freq 2 L:</b> %{y:.2f}<extra></extra>`,
            });
        }
    }
    if (processedData.right?.timesMs?.length > 0) {
        traces2.push({
            x: processedData.right.timesMs,
            y: processedData.right.params.amSwing,
            customdata: depthHover(processedData.right.params, 'amPlayedDepth'),
            name: 'AM Swing R',
            yaxis: 'y1',
            mode: 'lines',
            line: {
                color: plotColors.amdepth_r,
            },
            hovertemplate:
                `<b>Time:</b> %{x|%H:%M:%S}<br><b>AM Swing R:</b> %{y:.1f} points ${DEPTH_HOVER}<extra></extra>`,
        });
        traces2.push({
            x: processedData.right.timesMs,
            y: processedData.right.params.amFreq,
            name: 'AM Freq R',
            yaxis: 'y2',
            mode: 'lines',
            line: {
                color: plotColors.amfreq_r_yellow,
                width: 1,
            },
            hovertemplate: `<b>Time:</b> %{x|%H:%M:%S}<br><b>AM Freq R:</b> %{y:.2f}<extra></extra>`,
        });

        if (scriptUsesAm2 && processedData.right.params.amDepth2.filter((d) => d !== null).length > 0) {
            traces2.push({
                x: processedData.right.timesMs,
                y: processedData.right.params.amSwing2,
                customdata: depthHover(processedData.right.params, 'amPlayedDepth2'),
                name: 'AM Swing 2 R',
                yaxis: 'y1',
                mode: 'lines',
                line: {
                    color: plotColors.amdepth_r,
                },
                hovertemplate:
                    `<b>Time:</b> %{x|%H:%M:%S}<br><b>AM Swing 2 R:</b> %{y:.1f} points ${DEPTH_HOVER}<extra></extra>`,
            });
            traces2.push({
                x: processedData.right.timesMs,
                y: processedData.right.params.amFreq2,
                name: 'AM Freq 2 R',
                yaxis: 'y2',
                mode: 'lines',
                line: {
                    color: plotColors.amfreq_r_yellow,
                    width: 1,
                },
                hovertemplate: `<b>Time:</b> %{x|%H:%M:%S}<br><b>AM Freq 2 R:</b> %{y:.2f}<extra></extra>`,
            });
        }
    }
    const layout2 = {
        ...baseLayout,
        title: {
            text: `<b>Amplitude Modulation</b><br>${titlePrefix}`,
            font: {
                color: plotColors.font_color,
                family: systemFontStack,
            },
        },
        yaxis: {
            title: {
                text: 'AM Swing (volume points)',
                font: {
                    color: plotColors.font_color,
                    family: systemFontStack,
                },
            },
            range: amAxes.left,
            gridcolor: plotColors.grid_color,
            linecolor: plotColors.line_color,
            zerolinecolor: plotColors.line_color,
            tickfont: {
                color: plotColors.tick_color,
                family: systemFontStack,
            },
        },
        yaxis2: {
            title: {
                text: 'AM Freq',
                font: {
                    color: plotColors.font_color,
                    family: systemFontStack,
                },
            },
            overlaying: 'y',
            side: 'right',
            ...amAxes.right,
            gridcolor: plotColors.grid_color,
            linecolor: plotColors.line_color,
            zerolinecolor: plotColors.line_color,
            tickfont: {
                color: plotColors.tick_color,
                family: systemFontStack,
            },
        },
    };
    drawTimeline(plotDiv2, traces2, layout2, totalDurationMs);
    // Plot 3
    const traces3 = [];
    if (processedData.left?.timesMs?.length > 0) {
        traces3.push({
            x: processedData.left.timesMs,
            y: processedData.left.params.fmDepth,
            name: 'FM Depth L',
            yaxis: 'y1',
            mode: 'lines',
            line: {
                color: plotColors.fmdepth_l,
            },
            hovertemplate: `<b>Time:</b> %{x|%H:%M:%S}<br><b>FM Depth L:</b> %{y:.1f}<extra></extra>`,
        });
        traces3.push({
            x: processedData.left.timesMs,
            y: processedData.left.params.fmFreq,
            name: 'FM Freq L',
            yaxis: 'y2',
            mode: 'lines',
            line: {
                color: plotColors.fmfreq_l_red,
                width: 1,
            },
            hovertemplate: `<b>Time:</b> %{x|%H:%M:%S}<br><b>FM Freq L:</b> %{y:.2f}<extra></extra>`,
        });
    }
    if (processedData.right?.timesMs?.length > 0) {
        traces3.push({
            x: processedData.right.timesMs,
            y: processedData.right.params.fmDepth,
            name: 'FM Depth R',
            yaxis: 'y1',
            mode: 'lines',
            line: {
                color: plotColors.fmdepth_r,
            },
            hovertemplate: `<b>Time:</b> %{x|%H:%M:%S}<br><b>FM Depth R:</b> %{y:.1f}<extra></extra>`,
        });
        traces3.push({
            x: processedData.right.timesMs,
            y: processedData.right.params.fmFreq,
            name: 'FM Freq R',
            yaxis: 'y2',
            mode: 'lines',
            line: {
                color: plotColors.fmfreq_r_yellow,
                width: 1,
            },
            hovertemplate: `<b>Time:</b> %{x|%H:%M:%S}<br><b>FM Freq R:</b> %{y:.2f}<extra></extra>`,
        });
    }
    const layout3 = {
        ...baseLayout,
        title: {
            text: `<b>Frequency Modulation</b><br>${titlePrefix}`,
            font: {
                color: plotColors.font_color,
                family: systemFontStack,
            },
        },
        yaxis: {
            title: {
                text: 'FM Depth',
                font: {
                    color: plotColors.font_color,
                    family: systemFontStack,
                },
            },
            range: fmAxes.left,
            gridcolor: plotColors.grid_color,
            linecolor: plotColors.line_color,
            zerolinecolor: plotColors.line_color,
            tickfont: {
                color: plotColors.tick_color,
                family: systemFontStack,
            },
        },
        yaxis2: {
            title: {
                text: 'FM Freq',
                font: {
                    color: plotColors.font_color,
                    family: systemFontStack,
                },
            },
            overlaying: 'y',
            side: 'right',
            ...fmAxes.right,
            gridcolor: plotColors.grid_color,
            linecolor: plotColors.line_color,
            zerolinecolor: plotColors.line_color,
            tickfont: {
                color: plotColors.tick_color,
                family: systemFontStack,
            },
        },
    };
    drawTimeline(plotDiv3, traces3, layout3, totalDurationMs);
}
