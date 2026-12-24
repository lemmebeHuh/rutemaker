/**
 * FakeStrava - Main App Controller v3
 * Integrates: Cadence Engine, Power Engine, Review Modal
 */

const App = (() => {
  'use strict';

  let state = {
    mode: 'upload',
    sport: 'Biking',
    originalTrackpoints: [],
    uploadedTrackpoints: [], // as loaded from a file, to undo waypoint edits
    routeData: null,
    isDrawMode: false,
    clonedStream: null,
    clonedStreamId: null,
    lastGeneratedTps: null,
    lastGeneratedData: null,
  };

  const $ = (id) => document.getElementById(id);
  const $$ = (sel) => document.querySelectorAll(sel);

  const DEFAULT_SPEEDS = { Biking: 25, Running: 10, Walking: 5 }; // km/h

  // --- UI Helpers ---

  function formatPace(speedKmh) {
    if (speedKmh <= 0) return "--:--";
    const minsPerKm = 60 / speedKmh;
    const mins = Math.floor(minsPerKm);
    const secs = Math.floor((minsPerKm - mins) * 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  }

  function formatSpeedUI(speedKmh) {
    if (!speedKmh && speedKmh !== 0) return { val: '--', unit: 'km/h' };
    if (state.sport === 'Running' || state.sport === 'Walking') {
      return { val: formatPace(speedKmh), unit: '/km' };
    }
    return { val: speedKmh.toFixed(1), unit: 'km/h' };
  }

  function getTargetSpeed() {
    const speed = parseFloat($('ctrl-target-speed').value);
    return speed > 0 ? speed : DEFAULT_SPEEDS[state.sport];
  }

  // Value for a datetime-local input, in the user's time zone
  function toLocalInputValue(date) {
    return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }

  function setThemeLabel(toggle, theme) {
    toggle.innerHTML = theme === 'dark'
      ? '☀️<span class="btn-label">Light Mode</span>'
      : '🌙<span class="btn-label">Dark Mode</span>';
  }

  function init() {
    if (!$('map-container')) return; // login screen

    const themeToggle = document.getElementById('theme-toggle');
    const currentTheme = localStorage.getItem('theme') || 'light';
    document.documentElement.setAttribute('data-theme', currentTheme);
    if (themeToggle) {
      setThemeLabel(themeToggle, currentTheme);
      themeToggle.addEventListener('click', () => {
        const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
        const newTheme = isDark ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', newTheme);
        localStorage.setItem('theme', newTheme);
        setThemeLabel(themeToggle, newTheme);
      });
    }

    MapPreview.init('map-container', onRouteCalculated);
    bindModeTabEvents();
    bindSportSelectorEvents();
    bindUploadEvents();
    bindControlEvents();
    bindGenerateEvent();
      bindFirebaseEvents();
    bindDrawModeEvents();
    bindAccordion();
    bindReviewModal();
    bindCadencePowerToggles();

    $('ctrl-start-time').value = toLocalInputValue(new Date());

    $('btn-snap-roads').addEventListener('click', () => {
      const btn = $('btn-snap-roads');
      const isSnap = MapPreview.isSnapEnabled();
      MapPreview.setSnapToRoads(!isSnap);
      btn.textContent = !isSnap ? 'Snap: ON' : 'Snap: OFF';
      btn.classList.toggle('active', !isSnap);
    });
    $('btn-freehand').addEventListener('click', () => {
      const btn = $('btn-freehand');
      const isActive = btn.classList.contains('active');
      MapPreview.setFreehandMode(!isActive);
    });
    $('btn-undo').addEventListener('click', () => MapPreview.undo());
    $('btn-redo').addEventListener('click', () => MapPreview.redo());

    updateStatus('Ready - Upload a TCX/GPX file or draw a route');

    // Strava API Bindings
    const btnSettings = $('btn-settings');
    const settingsModal = $('settings-modal');
    if (btnSettings && settingsModal) {
      btnSettings.addEventListener('click', () => {
        settingsModal.style.display = 'flex';
        try {
          const raw = localStorage.getItem('midrunners_admin_pricing');
          if (raw && $('cfg-hr-mid-pace')) {
            const parsed = JSON.parse(raw);
            if (parsed.hrRuleMidPace) $('cfg-hr-mid-pace').value = parsed.hrRuleMidPace;
          }
        } catch (e) {}
      });
      $('btn-settings-cancel').addEventListener('click', () => settingsModal.style.display = 'none');
      $('btn-settings-save').addEventListener('click', () => {
        const token = $('strava-access-token').value.trim();
        if (token) localStorage.setItem('strava_token', token);
        if ($('cfg-hr-mid-pace')) {
          const hrRule = $('cfg-hr-mid-pace').value;
          localStorage.setItem('midrunners_admin_pricing', JSON.stringify({ hrRuleMidPace: hrRule }));
        }
        settingsModal.style.display = 'none';
        showToast('Settings & Pricing rule saved', 'success');
      });
      const savedToken = localStorage.getItem('strava_token');
      if (savedToken) $('strava-access-token').value = savedToken;
    }

    const btnImport = $('btn-import-route');
    if (btnImport) {
      btnImport.addEventListener('click', async () => {
        const urlOrId = $('strava-route-url').value.trim();
        const token = localStorage.getItem('strava_token');
        if (!urlOrId) return showToast('Please enter Route ID or URL', 'error');
        if (!token) return showToast('Please set Strava Access Token in Settings', 'error');
        
        const origText = btnImport.textContent;
        btnImport.textContent = 'Importing...';
        btnImport.disabled = true;
        try {
          const gpxText = await StravaAPI.getRouteGPX(urlOrId, token);
          const blob = new Blob([gpxText], { type: 'text/xml' });
          const file = new File([blob], `route_${urlOrId}.gpx`, { type: 'text/xml' });
          handleFile(file);
        } catch (err) {
          showToast(err.message, 'error');
        } finally {
          btnImport.textContent = origText;
          btnImport.disabled = false;
        }
      });
    }

    const btnClone = $('btn-clone-biometrics');
    if (btnClone) {
      btnClone.addEventListener('click', async () => {
        const urlOrId = $('strava-activity-url').value.trim();
        const token = localStorage.getItem('strava_token');
        if (!urlOrId) return showToast('Please enter Activity ID or URL', 'error');
        if (!token) return showToast('Please set Strava Access Token in Settings', 'error');
        
        const origText = btnClone.textContent;
        btnClone.textContent = 'Cloning...';
        btnClone.disabled = true;
        $('clone-status').textContent = 'Fetching streams...';
        $('clone-status').style.color = 'var(--text-tertiary)';
        try {
          const streamData = await StravaAPI.getActivityStreams(urlOrId, token);
          state.clonedStream = streamData;
          state.clonedStreamId = urlOrId;
          $('clone-status').textContent = `Success! Cloned from Activity ${urlOrId}. Will be applied on Generation.`;
          $('clone-status').style.color = '#4ade80';
          showToast('Biometrics cloned!', 'success');
        } catch (err) {
          $('clone-status').textContent = err.message;
          $('clone-status').style.color = '#ef4444';
          showToast(err.message, 'error');
          state.clonedStream = null;
        } finally {
          btnClone.textContent = origText;
          btnClone.disabled = false;
        }
      });
    }

  }

  function bindCadencePowerToggles() {
    const powerToggle = $('ctrl-power-enabled');
    const powerControls = $('power-controls');
    if (powerToggle && powerControls) {
      powerToggle.addEventListener('change', () => {
        powerControls.style.display = powerToggle.checked ? 'block' : 'none';
      });
    }
  }

  function bindAccordion() {
    $$('.accordion-header').forEach(header => {
      header.addEventListener('click', () => {
        const isOpen = header.parentElement.classList.toggle('active');
        header.setAttribute('aria-expanded', isOpen);
      });
    });
  }

  function bindModeTabEvents() {
    $$('.mode-tab').forEach(tab => {
      tab.addEventListener('click', () => setMode(tab.dataset.mode));
    });
  }

  function setMode(mode) {
    const isDraw = mode === 'draw';
    const hasRoute = state.originalTrackpoints.length > 0;
    state.mode = mode;
    state.isDrawMode = isDraw;
    $$('.mode-tab').forEach(t => t.classList.toggle('active', t.dataset.mode === mode));

    $('upload-zone').style.display = isDraw ? 'none' : '';
    $('draw-mode-banner').classList.toggle('visible', isDraw);
    $('draw-controls').style.display = isDraw ? 'block' : 'none';
    $('btn-edit-uploaded').style.display = !isDraw && hasRoute ? '' : 'none';
    $('btn-freehand').style.display = isDraw ? '' : 'none';
    $('btn-snap-roads').style.display = isDraw ? '' : 'none';

    // The current route stays in place, so switching tabs never loses or changes it
    MapPreview.setDrawMode(isDraw, state.sport);
    if (isDraw) updateStatus(hasRoute ? 'Edit mode - Move or add waypoints' : 'Draw mode - Tap the map to add waypoints');
    MapPreview.invalidateSize();
  }

  function setSport(sport) {
    state.sport = sport;
    $$('.sport-btn').forEach(b => b.classList.toggle('active', b.dataset.sport === sport));
    const isPace = sport === 'Running' || sport === 'Walking';
    ['lbl-orig-avg-spd', 'lbl-mod-avg-spd'].forEach(id => { $(id).textContent = isPace ? 'Avg Pace' : 'Avg Spd'; });
    ['lbl-orig-max-spd', 'lbl-mod-max-spd'].forEach(id => { $(id).textContent = isPace ? 'Max Pace' : 'Max Spd'; });
  }

  function setTargetSpeed(speedKmh) {
    $('ctrl-target-speed').value = speedKmh.toFixed(1);
  }

  function bindSportSelectorEvents() {
    $$('.sport-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        setSport(btn.dataset.sport);
        setTargetSpeed(DEFAULT_SPEEDS[state.sport]);
        MapPreview.setSport(state.sport);
        displayModifiedPreview();
      });
    });
  }

  function bindUploadEvents() {
    const uploadZone = $('upload-zone'); // a <label> for the file input
    const fileInput = $('file-input');

    // Phone file pickers do not know .gpx/.tcx and grey those files out
    if (window.matchMedia('(pointer: coarse)').matches) {
      fileInput.removeAttribute('accept');
    }

    fileInput.addEventListener('change', () => {
      if (fileInput.files.length > 0) handleFile(fileInput.files[0]);
      fileInput.value = ''; // so the same file can be chosen again
    });
    uploadZone.addEventListener('dragover', (e) => { e.preventDefault(); uploadZone.classList.add('drag-over'); });
    uploadZone.addEventListener('dragleave', () => uploadZone.classList.remove('drag-over'));
    uploadZone.addEventListener('drop', (e) => {
      e.preventDefault(); uploadZone.classList.remove('drag-over');
      if (e.dataTransfer.files.length > 0) handleFile(e.dataTransfer.files[0]);
    });
  }

  function setUploadZone(icon, text, hint, hasFile) {
    const uploadZone = $('upload-zone');
    uploadZone.classList.toggle('has-file', hasFile);
    uploadZone.querySelector('.upload-icon').textContent = icon;
    uploadZone.querySelector('.upload-text').textContent = text;
    uploadZone.querySelector('.upload-hint').textContent = hint;
  }

  // Goes by content, not extension: phones may save the file as "route.gpx.xml" or "route.gpx.txt"
  function detectParser(text) {
    if (/<(\w+:)?gpx[\s>]/i.test(text)) return GPXParser;
    if (/<(\w+:)?TrainingCenterDatabase[\s>]/i.test(text)) return TCXParser;
    return null;
  }

  function handleFile(file) {
    if (/\.zip$/i.test(file.name)) {
      showToast('Extract the .zip first, then upload the .gpx or .tcx file', 'error');
      return;
    }
    updateStatus(`Reading ${file.name}...`);
    const reader = new FileReader();
    reader.onerror = () => {
      showToast('Could not read the file', 'error');
      updateStatus('Could not read the file');
    };
    reader.onload = (e) => {
      try {
        loadActivityFile(file.name, e.target.result);
      } catch (err) {
        console.error(err);
        showToast('Parse failed: ' + err.message, 'error');
        updateStatus('Parse failed');
      }
    };
    reader.readAsText(file);
  }

  function loadActivityFile(fileName, text) {
    const parser = detectParser(text);
    if (!parser) throw new Error('not a .tcx or .gpx file');

    const parsedData = parser.parse(text);
    let trackpoints = parser.getAllTrackpoints(parsedData);
    if (!trackpoints.some(tp => tp.position)) throw new Error('no GPS points in this file');

    const activity = parsedData.activities[0];
    setSport(DEFAULT_SPEEDS[activity.sport] ? activity.sport : state.sport);
    MapPreview.setDrawMode(state.isDrawMode, state.sport);

    const avgSpeedKmh = activity.summary.avgSpeed * 3.6;
    const speedKmh = avgSpeedKmh > 0 ? avgSpeedKmh : DEFAULT_SPEEDS[state.sport];
    setTargetSpeed(speedKmh);

    // Route-only files have no <time>: build a timeline from the chosen start time
    const startInput = new Date($('ctrl-start-time').value);
    const startTime = isNaN(startInput.getTime()) ? new Date() : startInput;
    trackpoints = RouteEngine.ensureTimestamps(trackpoints, speedKmh, startTime.toISOString());

    showLoadedTrack(trackpoints);
    displayModifiedPreview();

    setUploadZone('Success', fileName, `${trackpoints.length} trackpoints - tap to change`, true);
    showToast('Loaded successfully', 'success');
    updateStatus(`File loaded - ${fileName}`);

    // On phones the map is below the upload form
    if (window.matchMedia('(max-width: 768px)').matches) {
      $('map-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  // Makes a complete track (from a file or the cloud) the current route
  function showLoadedTrack(trackpoints) {
    state.originalTrackpoints = trackpoints;
    state.uploadedTrackpoints = trackpoints;
    $('ctrl-start-time').value = toLocalInputValue(new Date(trackpoints[0].time));
    MapPreview.clearRoutes();
    MapPreview.loadWaypoints(RouteSimplifier.simplifyToWaypoints(trackpoints, 40));
    MapPreview.displayRoute(trackpoints, 'original');
    displayOriginalStats();
    updateRouteDistance();
    $('btn-generate').disabled = false;
    $('btn-edit-uploaded').style.display = state.isDrawMode ? 'none' : '';
  }

  function updateRouteDistance() {
    const stats = calcStats(state.originalTrackpoints);
    $('route-distance').textContent = `${stats ? stats.distanceKm.toFixed(2) : 0} km`;
  }

  function bindDrawModeEvents() {
    $('btn-edit-uploaded').addEventListener('click', () => setMode('draw'));

    $('btn-clear-waypoints').addEventListener('click', () => {
      MapPreview.clearWaypoints();
      state.uploadedTrackpoints = [];
      clearRoute();
      $('btn-edit-uploaded').style.display = 'none';
      setUploadZone('Upload', 'Drop a TCX / GPX file here or tap to browse', '.tcx or .gpx files from Strava, Garmin, etc.', false);
    });
  }

  function clearRoute() {
    state.originalTrackpoints = [];
    MapPreview.clearRoutes();
    clearStats();
    updateRouteDistance();
  }

  // --- Generate: now opens review modal instead of downloading ---
  function bindGenerateEvent() {
    $('btn-generate').addEventListener('click', () => {
      if (state.originalTrackpoints.length === 0) return;
      updateStatus('Generating...');
      try {
        const tps = getModifiedTrackpoints();
        state.lastGeneratedTps = tps;
        openReviewModal(tps);
        updateStatus('Review your activity data');
      } catch (err) {
        console.error(err);
        showToast('Generation failed', 'error');
        updateStatus('Error generating');
      }
    });
  }

  // --- Review Modal ---
  function bindReviewModal() {
    $('btn-review-close').addEventListener('click', closeReviewModal);
    $('btn-review-back').addEventListener('click', closeReviewModal);
    $('btn-review-download').addEventListener('click', () => {
      closeReviewModal();
      downloadFile();
    });

    // Close on backdrop click
    const backdrop = document.querySelector('.review-modal-backdrop');
    if (backdrop) {
      backdrop.addEventListener('click', closeReviewModal);
    }

    // Close on Escape
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && $('review-modal').style.display !== 'none') {
        closeReviewModal();
      }
    });
  }

  function openReviewModal(tps) {
    const modal = $('review-modal');
    modal.style.display = 'flex';
    populateReviewData(tps);
  }

  function closeReviewModal() {
    $('review-modal').style.display = 'none';
  }

  function downloadFile() {
    const weightEl = document.getElementById('ctrl-weight');
    const weight = weightEl && weightEl.value ? parseFloat(weightEl.value) : 72;
    const tps = state.lastGeneratedTps;
    if (!tps || tps.length === 0) return;

    // All laps are merged into one, because the trackpoints already cover the whole activity
    const sourceData = TCXGenerator.createEmptyActivity(state.sport, tps[0].time);
    sourceData.activities[0].laps[0].tracks[0].trackpoints = tps;

    // Calculate calories to inject into the sourceData before generating TCX/FIT
    const stats = calcStats(tps);
    if (stats) {
      sourceData.activities[0].laps[0].calories = estimateCalories(tps, stats, weight);
    }

    const deviceEl = document.getElementById('ctrl-device');
    const formatEl = document.getElementById('ctrl-format');
    const selectedDevice = deviceEl ? deviceEl.value : 'Garmin Forerunner 945';
    const format = formatEl ? formatEl.value : 'tcx';

    let finalData;
    if (format === 'fit') {
      finalData = FITGenerator.generate(sourceData, { sport: state.sport, creator: selectedDevice });
    } else {
      finalData = TCXGenerator.generate(sourceData, { sport: state.sport, creator: selectedDevice });
    }

    const blob = new Blob([finalData], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Forged_${state.sport}_Activity.${format}`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 10000); // Safari on iOS reads the blob after the click

    showToast('File Downloaded', 'success');
    updateStatus('Download complete');
  }

  function populateReviewData(tps) {
    const weightEl = document.getElementById('ctrl-weight');
    const weight = weightEl && weightEl.value ? parseFloat(weightEl.value) : 72;
    const stats = calcStats(tps);
    if (!stats) return;

    const isPace = state.sport === 'Running' || state.sport === 'Walking';

    // Summary grid
    $('rv-distance').textContent = stats.distanceKm.toFixed(2).replace('.', ',');
    $('rv-moving-time').textContent = formatDuration(stats.movingTimeSec);
    $('rv-elevation').textContent = Math.round(stats.elevGain);

    if (isPace) {
      $('rv-pace-label').textContent = 'Pace Rata2';
      $('rv-pace').textContent = formatPace(stats.avgSpeedKmh);
      $('rv-pace-unit').textContent = '/km';
    } else {
      $('rv-pace-label').textContent = 'Kecepatan Rata2';
      $('rv-pace').textContent = stats.avgSpeedKmh.toFixed(1).replace('.', ',');
      $('rv-pace-unit').textContent = 'km/h';
    }

    // Calories (estimated: HR-based or MET-based)
    const calories = estimateCalories(tps, stats, weight);
    $('rv-calories').textContent = calories;

    // HR data
    const hrData = extractHRData(tps);
    if (hrData.count > 0) {
      $('rv-avg-hr').textContent = hrData.avg;
      $('rv-hr-avg-val').textContent = `${hrData.avg} bpm`;
      $('rv-hr-max-val').textContent = `${hrData.max} bpm`;
      $('rv-hr-section').style.display = '';
      $('rv-zones-section').style.display = '';
      renderHRZones(hrData, tps);
      renderHRChart(tps, stats);
    } else {
      $('rv-avg-hr').textContent = '--';
      $('rv-hr-section').style.display = 'none';
      $('rv-zones-section').style.display = 'none';
    }

    // Pace chart + splits
    renderPaceChart(tps, stats, isPace);
    renderPaceSplits(tps, isPace);

    // Cadence
    const cadenceData = extractCadenceData(tps);
    const cadenceSection = $('rv-cadence-section');
    if (cadenceData.count > 0) {
      cadenceSection.style.display = '';
      const unit = state.sport === 'Biking' ? ' rpm' : ' spm';
      $('rv-cadence-avg').textContent = cadenceData.avg + unit;
      $('rv-cadence-max').textContent = cadenceData.max + unit;
    } else {
      cadenceSection.style.display = 'none';
    }

    // Power
    const powerData = extractPowerData(tps);
    const powerSection = $('rv-power-section');
    if (powerData.count > 0) {
      powerSection.style.display = '';
      $('rv-power-avg').textContent = powerData.avg + ' W';
      $('rv-power-max').textContent = powerData.max + ' W';
      renderPowerChart(tps, stats);
    } else {
      powerSection.style.display = 'none';
    }

    // Warnings
    const warnings = checkRealism(tps, stats, hrData, cadenceData);
    const warningsSection = $('rv-warnings-section');
    const warningsList = $('rv-warnings-list');
    warningsList.innerHTML = '';
    if (warnings.length > 0) {
      warningsSection.style.display = '';
      warnings.forEach(w => {
        const item = document.createElement('div');
        item.className = 'review-warning-item';
        item.textContent = w;
        warningsList.appendChild(item);
      });
    } else {
      warningsSection.style.display = 'none';
    }
  }

  // --- Data extraction helpers ---

  function extractHRData(tps) {
    let sum = 0, count = 0, max = 0, min = 999;
    for (const tp of tps) {
      if (tp.heartRateBpm && tp.heartRateBpm > 0) {
        sum += tp.heartRateBpm;
        count++;
        if (tp.heartRateBpm > max) max = tp.heartRateBpm;
        if (tp.heartRateBpm < min) min = tp.heartRateBpm;
      }
    }
    return { avg: count > 0 ? Math.round(sum / count) : 0, max, min, count };
  }

  function extractCadenceData(tps) {
    let sum = 0, count = 0, max = 0;
    for (const tp of tps) {
      const c = tp.cadence || tp.runCadence || 0;
      if (c > 0) {
        sum += c;
        count++;
        if (c > max) max = c;
      }
    }
    return { avg: count > 0 ? Math.round(sum / count) : 0, max, count };
  }

  function extractPowerData(tps) {
    let sum = 0, count = 0, max = 0;
    for (const tp of tps) {
      if (tp.power && tp.power > 0) {
        sum += tp.power;
        count++;
        if (tp.power > max) max = tp.power;
      }
    }
    return { avg: count > 0 ? Math.round(sum / count) : 0, max, count };
  }

  function estimateCalories(tps, stats, userWeight) {
    const weight = userWeight || 72;
    const hrData = extractHRData(tps);
    const durationMin = stats.movingTimeSec / 60;
    if (hrData.count > 0 && hrData.avg > 0) {
      // Keytel formula (simplified)
      const hr = hrData.avg;
      const cal = durationMin * (0.6309 * hr + 0.1988 * weight + 0.2017 * 30 - 55.0969) / 4.184;
      return Math.round(Math.max(cal, durationMin * 4));
    }
    // MET-based fallback
    const met = state.sport === 'Running' ? 9.8 : state.sport === 'Biking' ? 7.5 : 3.5;
    return Math.round(met * weight * (durationMin / 60));
  }

  // --- Chart rendering (Canvas-based, Strava-style) ---

  function renderPaceChart(tps, stats, isPace) {
    const canvas = $('rv-pace-chart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.parentElement.clientWidth - 24;
    const h = 120;
    canvas.width = w * 2;
    canvas.height = h * 2;
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    ctx.scale(2, 2);
    ctx.clearRect(0, 0, w, h);

    // Sample speed at regular distance intervals
    const sampleCount = Math.min(200, tps.length);
    const step = Math.max(1, Math.floor(tps.length / sampleCount));
    const speeds = [];
    for (let i = 0; i < tps.length; i += step) {
      speeds.push(tps[i].speed || 0);
    }

    if (speeds.length < 2) return;

    const speedsKmh = speeds.map(s => s * 3.6);
    const maxS = Math.max(...speedsKmh);
    const minS = Math.min(...speedsKmh.filter(s => s > 0.5));

    const margin = { top: 8, bottom: 8, left: 0, right: 0 };
    const chartW = w - margin.left - margin.right;
    const chartH = h - margin.top - margin.bottom;

    // Filled area chart (Strava style)
    ctx.beginPath();
    ctx.moveTo(margin.left, margin.top + chartH);
    for (let i = 0; i < speeds.length; i++) {
      const x = margin.left + (i / (speeds.length - 1)) * chartW;
      const val = speedsKmh[i];
      const norm = maxS > minS ? (val - minS) / (maxS - minS) : 0.5;
      const y = margin.top + chartH - norm * chartH;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(margin.left + chartW, margin.top + chartH);
    ctx.closePath();

    const grad = ctx.createLinearGradient(0, margin.top, 0, margin.top + chartH);
    grad.addColorStop(0, 'rgba(59, 130, 246, 0.4)');
    grad.addColorStop(1, 'rgba(59, 130, 246, 0.02)');
    ctx.fillStyle = grad;
    ctx.fill();

    // Line on top
    ctx.beginPath();
    for (let i = 0; i < speeds.length; i++) {
      const x = margin.left + (i / (speeds.length - 1)) * chartW;
      const val = speedsKmh[i];
      const norm = maxS > minS ? (val - minS) / (maxS - minS) : 0.5;
      const y = margin.top + chartH - norm * chartH;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#3b82f6';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Average dashed line
    const avgNorm = maxS > minS ? (stats.avgSpeedKmh - minS) / (maxS - minS) : 0.5;
    const avgY = margin.top + chartH - avgNorm * chartH;
    ctx.beginPath();
    ctx.setLineDash([4, 4]);
    ctx.moveTo(margin.left, avgY);
    ctx.lineTo(margin.left + chartW, avgY);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  function renderHRChart(tps, stats) {
    const canvas = $('rv-hr-chart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.parentElement.clientWidth - 24;
    const h = 120;
    canvas.width = w * 2;
    canvas.height = h * 2;
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    ctx.scale(2, 2);
    ctx.clearRect(0, 0, w, h);

    const sampleCount = Math.min(200, tps.length);
    const step = Math.max(1, Math.floor(tps.length / sampleCount));
    const hrs = [];
    for (let i = 0; i < tps.length; i += step) {
      hrs.push(tps[i].heartRateBpm || 0);
    }

    const validHRs = hrs.filter(h => h > 0);
    if (validHRs.length < 2) return;

    const maxHR = Math.max(...validHRs);
    const minHR = Math.min(...validHRs);

    const margin = { top: 8, bottom: 8, left: 0, right: 0 };
    const chartW = w - margin.left - margin.right;
    const chartH = h - margin.top - margin.bottom;

    // Dark area fill (mimicking Strava's HR graph)
    ctx.beginPath();
    ctx.moveTo(margin.left, margin.top + chartH);
    for (let i = 0; i < hrs.length; i++) {
      const x = margin.left + (i / (hrs.length - 1)) * chartW;
      const val = hrs[i] || minHR;
      const norm = maxHR > minHR ? (val - minHR) / (maxHR - minHR) : 0.5;
      const y = margin.top + chartH - norm * chartH;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(margin.left + chartW, margin.top + chartH);
    ctx.closePath();

    // Dark overlay
    const gradDark = ctx.createLinearGradient(0, margin.top, 0, margin.top + chartH);
    gradDark.addColorStop(0, 'rgba(40, 40, 50, 0.7)');
    gradDark.addColorStop(1, 'rgba(40, 40, 50, 0.1)');
    ctx.fillStyle = gradDark;
    ctx.fill();

    // Pink/red fill
    ctx.beginPath();
    ctx.moveTo(margin.left, margin.top + chartH);
    for (let i = 0; i < hrs.length; i++) {
      const x = margin.left + (i / (hrs.length - 1)) * chartW;
      const val = hrs[i] || minHR;
      const norm = maxHR > minHR ? (val - minHR) / (maxHR - minHR) : 0.5;
      const y = margin.top + chartH - norm * chartH * 0.8;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(margin.left + chartW, margin.top + chartH);
    ctx.closePath();
    const gradPink = ctx.createLinearGradient(0, margin.top, 0, margin.top + chartH);
    gradPink.addColorStop(0, 'rgba(252, 82, 0, 0.5)');
    gradPink.addColorStop(1, 'rgba(252, 82, 0, 0.1)');
    ctx.fillStyle = gradPink;
    ctx.fill();

    // Average dashed line
    const hrData = extractHRData(tps);
    const avgNorm = maxHR > minHR ? (hrData.avg - minHR) / (maxHR - minHR) : 0.5;
    const avgY = margin.top + chartH - avgNorm * chartH;
    ctx.beginPath();
    ctx.setLineDash([4, 4]);
    ctx.moveTo(margin.left, avgY);
    ctx.lineTo(margin.left + chartW, avgY);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.4)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  function renderPowerChart(tps, stats) {
    const canvas = $('rv-power-chart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const w = canvas.parentElement.clientWidth - 24;
    const h = 100;
    canvas.width = w * 2;
    canvas.height = h * 2;
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    ctx.scale(2, 2);
    ctx.clearRect(0, 0, w, h);

    const sampleCount = Math.min(200, tps.length);
    const step = Math.max(1, Math.floor(tps.length / sampleCount));
    const powers = [];
    for (let i = 0; i < tps.length; i += step) {
      powers.push(tps[i].power || 0);
    }

    const validPowers = powers.filter(p => p > 0);
    if (validPowers.length < 2) return;

    const maxP = Math.max(...validPowers);
    const minP = Math.min(...validPowers);

    const margin = { top: 8, bottom: 8, left: 0, right: 0 };
    const chartW = w;
    const chartH = h - margin.top - margin.bottom;

    ctx.beginPath();
    ctx.moveTo(0, margin.top + chartH);
    for (let i = 0; i < powers.length; i++) {
      const x = (i / (powers.length - 1)) * chartW;
      const val = powers[i];
      const norm = maxP > minP ? (val - minP) / (maxP - minP) : 0.5;
      const y = margin.top + chartH - norm * chartH;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(chartW, margin.top + chartH);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, margin.top, 0, margin.top + chartH);
    grad.addColorStop(0, 'rgba(192, 160, 255, 0.4)');
    grad.addColorStop(1, 'rgba(192, 160, 255, 0.02)');
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    for (let i = 0; i < powers.length; i++) {
      const x = (i / (powers.length - 1)) * chartW;
      const val = powers[i];
      const norm = maxP > minP ? (val - minP) / (maxP - minP) : 0.5;
      const y = margin.top + chartH - norm * chartH;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#c0a0ff';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  function renderHRZones(hrData, tps) {
    const container = $('rv-hr-zones');
    if (!container) return;
    container.innerHTML = '';

    const maxHR = parseInt($('ctrl-max-hr').value) || 190;

    // Strava zones based on max HR
    const zones = [
      { label: 'Z5', min: Math.round(maxHR * 0.90), max: maxHR, color: '#dc2626' },
      { label: 'Z4', min: Math.round(maxHR * 0.80), max: Math.round(maxHR * 0.90) - 1, color: '#f97316' },
      { label: 'Z3', min: Math.round(maxHR * 0.70), max: Math.round(maxHR * 0.80) - 1, color: '#facc15' },
      { label: 'Z2', min: Math.round(maxHR * 0.60), max: Math.round(maxHR * 0.70) - 1, color: '#f87171' },
      { label: 'Z1', min: 0, max: Math.round(maxHR * 0.60) - 1, color: '#fca5a5' },
    ];

    // Count time in each zone
    const zoneCounts = zones.map(() => 0);
    let totalHR = 0;
    for (const tp of tps) {
      if (!tp.heartRateBpm || tp.heartRateBpm <= 0) continue;
      totalHR++;
      for (let z = 0; z < zones.length; z++) {
        if (tp.heartRateBpm >= zones[z].min) {
          zoneCounts[z]++;
          break;
        }
      }
    }

    const maxPct = Math.max(...zoneCounts.map(c => totalHR > 0 ? c / totalHR : 0));

    zones.forEach((zone, i) => {
      const pct = totalHR > 0 ? Math.round((zoneCounts[i] / totalHR) * 100) : 0;
      const barWidth = maxPct > 0 ? (zoneCounts[i] / totalHR) / maxPct * 100 : 0;

      const row = document.createElement('div');
      row.className = `review-zone-row zone-${5 - i}`;
      row.innerHTML = `
        <span class="review-zone-label">${zone.label}</span>
        <div class="review-zone-bar-track">
          <div class="review-zone-bar-fill" style="width:${barWidth}%"></div>
        </div>
        <span class="review-zone-pct">${pct}%</span>
        <span class="review-zone-range">${zone.min === 0 ? '0' : zone.min}-${zone.max} bpm</span>
      `;
      container.appendChild(row);
    });
  }

  function renderPaceSplits(tps, isPace) {
    const container = $('rv-pace-splits');
    if (!container) return;
    container.innerHTML = '';

    // Calculate pace per km
    let cumDist = 0;
    let kmStart = 0;
    const splits = [];

    for (let i = 1; i < tps.length; i++) {
      if (tps[i].position && tps[i - 1].position) {
        cumDist += RouteEngine.haversineDistance(
          tps[i-1].position.latitudeDegrees, tps[i-1].position.longitudeDegrees,
          tps[i].position.latitudeDegrees, tps[i].position.longitudeDegrees
        );
      }

      if (cumDist >= (splits.length + 1) * 1000) {
        const dt = (new Date(tps[i].time).getTime() - new Date(tps[kmStart].time).getTime()) / 1000;
        const distKm = (cumDist - splits.length * 1000) / 1000;
        const speedKmh = distKm > 0 ? (distKm / (dt / 3600)) : 0;
        splits.push({ km: splits.length + 1, speedKmh, timeSec: dt });
        kmStart = i;
      }
    }

    if (splits.length === 0) return;

    const maxSpeed = Math.max(...splits.map(s => s.speedKmh));
    const minSpeed = Math.min(...splits.filter(s => s.speedKmh > 0).map(s => s.speedKmh));

    splits.forEach(split => {
      const barWidth = maxSpeed > 0 ? (split.speedKmh / maxSpeed) * 100 : 0;
      const label = isPace ? formatPace(split.speedKmh) : split.speedKmh.toFixed(1);

      const row = document.createElement('div');
      row.className = 'review-pace-split';
      row.innerHTML = `
        <span class="review-pace-split-km">${split.km}</span>
        <div class="review-pace-split-bar-track">
          <div class="review-pace-split-bar-fill" style="width:${barWidth}%"></div>
        </div>
        <span class="review-pace-split-value">${label}</span>
      `;
      container.appendChild(row);
    });
  }

  // --- Realism checks ---
  function checkRealism(tps, stats, hrData, cadenceData) {
    const warnings = [];

    // 1. Pace too constant (low coefficient of variation)
    if (tps.length > 100) {
      const speeds = tps.filter(tp => tp.speed > 0.5).map(tp => tp.speed);
      if (speeds.length > 50) {
        const mean = speeds.reduce((a, b) => a + b, 0) / speeds.length;
        const variance = speeds.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / speeds.length;
        const cv = Math.sqrt(variance) / mean;
        if (cv < 0.03) {
          warnings.push('Pace terlalu konstan. Manusia normal punya variasi pace ±5-10% per km.');
        }
      }
    }

    // 2. HR too flat
    if (hrData.count > 50) {
      const range = hrData.max - hrData.min;
      if (range < 10) {
        warnings.push('Heart rate terlalu flat (range < 10 bpm). Data HR asli biasanya punya range 15-40+ bpm.');
      }
    }

    // 3. HR not matching pace
    if (hrData.count > 0 && stats.avgSpeedKmh > 0) {
      if (state.sport === 'Running') {
        if (stats.avgSpeedKmh > 12 && hrData.avg < 120) {
          warnings.push('Pace cepat (< 5:00/km) tapi HR rata-rata rendah (< 120 bpm). Tidak realistis untuk kebanyakan orang.');
        }
        if (stats.avgSpeedKmh < 8 && hrData.avg > 170) {
          warnings.push('Pace santai (> 7:30/km) tapi HR rata-rata tinggi (> 170 bpm). Tidak umum untuk pelari biasa.');
        }
      }
    }

    // 4. Cadence out of range
    if (cadenceData.count > 0) {
      if (state.sport === 'Running' && (cadenceData.avg < 140 || cadenceData.avg > 210)) {
        warnings.push(`Cadence running ${cadenceData.avg} spm di luar range normal (150-200 spm).`);
      }
    }

    return warnings;
  }

  function bindControlEvents() {
    bindSlider('ctrl-trim-start', 'trim-start-value', v => `${v}%`);
    bindSlider('ctrl-trim-end', 'trim-end-value', v => `${v}%`);
    bindSlider('ctrl-elev-offset', 'elev-offset-value', v => `${v>0?'+':''}${v}m`);
    bindSlider('ctrl-sidewalk-offset', 'sidewalk-offset-value', v => `${v>0?'+':''}${v}m`);
    bindSlider('ctrl-gps-jitter', 'gps-jitter-value', v => `${v}%`);
    bindSlider('ctrl-speed-noise', 'speed-noise-value', v => `${v}%`);
    bindSlider('ctrl-target-hr', 'target-hr-value', v => `${v} bpm`);
    bindSlider('ctrl-max-hr', 'max-hr-value', v => `${v} bpm`);
    bindSlider('ctrl-resting-hr', 'resting-hr-value', v => `${v} bpm`);

    let timer;
    ['ctrl-target-speed','ctrl-trim-start','ctrl-trim-end','ctrl-loop-count','ctrl-elev-offset','ctrl-reverse',
     'ctrl-start-time','ctrl-sidewalk-offset','ctrl-gps-jitter','ctrl-speed-noise','ctrl-add-stops','ctrl-warmup','ctrl-target-hr', 'ctrl-pacing-strategy',
     'ctrl-max-speed','ctrl-pause-handling','ctrl-hr-enabled','ctrl-max-hr','ctrl-resting-hr'].forEach(id => {
      const el = $(id);
      if (el) {
        el.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => displayModifiedPreview(), 200); });
        el.addEventListener('change', () => { clearTimeout(timer); timer = setTimeout(() => displayModifiedPreview(), 100); });
      }
    });
  }

  function bindSlider(id, valId, formatter) {
    const el = $(id);
    if (!el) return;
    el.addEventListener('input', (e) => {
      updateControlValue(valId, formatter(e.target.value));
    });
  }

  function onRouteCalculated(routeData) {
    state.routeData = routeData;
    if (!routeData) { clearRoute(); return; }
    if (routeData.restoreUploaded) {
      state.originalTrackpoints = state.uploadedTrackpoints;
      MapPreview.displayRoute(state.originalTrackpoints, 'original');
    } else {
      state.originalTrackpoints = RouteEngine.generateTrackpointsFromRoute(routeData.coordinates);
      MapPreview.clearRoutes();
      if (routeData.snapFailed) showToast('Road snapping failed, using straight lines', 'error');
    }
    updateRouteDistance();
    displayModifiedPreview();
  }

  function getModifiedTrackpoints() {
    if (!state.originalTrackpoints || state.originalTrackpoints.length === 0) return [];
    let tps = [...state.originalTrackpoints.map(tp => ({ ...tp, position: tp.position ? { ...tp.position } : null }))];

    const trimStart = parseFloat($('ctrl-trim-start').value), trimEnd = parseFloat($('ctrl-trim-end').value);
    if (trimStart > 0 || trimEnd < 100) tps = RouteEngine.trimRoute(tps, trimStart, trimEnd);
    if ($('ctrl-reverse').checked) tps = RouteEngine.reverseRoute(tps);
    const loopCount = parseInt($('ctrl-loop-count').value);
    if (loopCount > 1) tps = RouteEngine.loopRoute(tps, loopCount);

    const newStart = $('ctrl-start-time').value;
    if (newStart) {
      try {
        const d = new Date(newStart);
        if (!isNaN(d.getTime())) tps = RouteEngine.timeShift(tps, d.toISOString());
      } catch(e) {}
    }

    const elev = parseFloat($('ctrl-elev-offset').value);
    if (elev !== 0) tps = RouteEngine.elevationOffset(tps, elev);

    
    const laneOffset = parseFloat($('ctrl-sidewalk-offset') ? $('ctrl-sidewalk-offset').value : 0);
    if (laneOffset !== 0) tps = RouteEngine.applyLaneOffset(tps, laneOffset);

    const pacingEl = $('ctrl-pacing-strategy');
    const pacingVal = pacingEl ? pacingEl.value : 'even';
    const targetSpeedKmh = getTargetSpeed();

    tps = RealismEngine.applyAll(tps, {
      gpsJitter: parseFloat($('ctrl-gps-jitter').value) / 100,
      speedVariance: parseFloat($('ctrl-speed-noise').value) / 100,
      addStops: $('ctrl-add-stops').checked,
      warmupCooldown: $('ctrl-warmup').checked,
      sport: state.sport,
      pacingStrategy: pacingVal,
      targetSpeedKmh: targetSpeedKmh,
    });

    tps = RouteEngine.scaleToTargetSpeed(tps, targetSpeedKmh);

    const pauseHandling = document.getElementById('ctrl-pause-handling') ? document.getElementById('ctrl-pause-handling').value : 'auto';
    if (pauseHandling === 'none') {
      tps = RouteEngine.removePauses(tps);
    }
    
    const maxSpeedInput = document.getElementById('ctrl-max-speed');
    if (maxSpeedInput && maxSpeedInput.value) {
      const maxSpeedKmh = parseFloat(maxSpeedInput.value);
      if (maxSpeedKmh > 0) {
        tps = RouteEngine.enforceMaxSpeed(tps, maxSpeedKmh);
      }
    }

    // Heart Rate
    if ($('ctrl-hr-enabled').checked) {
      tps = HeartRateEngine.generateHeartRate(tps, {
        sport: state.sport,
        maxHR: parseInt($('ctrl-max-hr').value),
        restingHR: parseInt($('ctrl-resting-hr').value),
      });
      const targetHR = parseFloat($('ctrl-target-hr').value);
      const targetMaxHR = parseFloat($('ctrl-max-hr').value);
      tps = HeartRateEngine.scaleToTargetHR(tps, targetHR, targetMaxHR);
    }

    // Cadence
    const cadenceEnabled = $('ctrl-cadence-enabled');
    if (cadenceEnabled && cadenceEnabled.checked) {
      tps = CadenceEngine.generateCadence(tps, { sport: state.sport });
      // For running/walking, move cadence to runCadence (TCX spec)
      if (state.sport === 'Running' || state.sport === 'Walking') {
        tps = tps.map(tp => {
          const c = tp.cadence;
          return { ...tp, position: tp.position ? { ...tp.position } : null, runCadence: c, cadence: null };
        });
      }
    }

    // Power
    const powerEnabled = $('ctrl-power-enabled');
    if (powerEnabled && powerEnabled.checked) {
      const riderWeight = parseFloat($('ctrl-rider-weight') ? $('ctrl-rider-weight').value : 72);
      tps = PowerEngine.generatePower(tps, {
        sport: state.sport,
        riderMassKg: riderWeight,
      });
    }

    return tps;
  }

  function calcStats(tps) {
    if (tps.length < 2) return null;
    let dist = 0;
    let movingTimeMs = 0;
    let maxSpeedKmh = 0;
    let startTimeMs = 0, endTimeMs = 0, totalTimeSec = 0;
    try {
      startTimeMs = new Date(tps[0].time).getTime();
      endTimeMs = new Date(tps[tps.length-1].time).getTime();
      if (isNaN(startTimeMs) || isNaN(endTimeMs)) throw new Error('no time');
      totalTimeSec = (endTimeMs - startTimeMs) / 1000;
    } catch(e) {
      let totalDist = 0;
      for (let i = 1; i < tps.length; i++) {
        if (tps[i].position && tps[i-1].position) {
          totalDist += RouteEngine.haversineDistance(
            tps[i-1].position.latitudeDegrees, tps[i-1].position.longitudeDegrees,
            tps[i].position.latitudeDegrees, tps[i].position.longitudeDegrees
          );
        }
      }
      const targetSpeedMs = getTargetSpeed() / 3.6;
      totalTimeSec = targetSpeedMs > 0 ? totalDist / targetSpeedMs : 0;
    }
    
    let elevGain = 0;
    let prevAlt = tps[0].altitudeMeters;

    for (let i = 1; i < tps.length; i++) {
      if (tps[i].position && tps[i-1].position) {
        const d = RouteEngine.haversineDistance(
          tps[i-1].position.latitudeDegrees, tps[i-1].position.longitudeDegrees,
          tps[i].position.latitudeDegrees, tps[i].position.longitudeDegrees
        );
        dist += d;
        
        let dt = 0;
        try { dt = new Date(tps[i].time).getTime() - new Date(tps[i-1].time).getTime(); if (isNaN(dt)) dt = 0; } catch(e) { dt = 0; }
        const speedKmh = tps[i].speed ? tps[i].speed * 3.6 : (dt > 0 ? (d / (dt/1000)) * 3.6 : 0);
        
        if (speedKmh > 1.8) {
          movingTimeMs += dt;
        }
        if (speedKmh > maxSpeedKmh) maxSpeedKmh = speedKmh;
      }
      
      if (tps[i].altitudeMeters != null) {
        if (prevAlt != null && tps[i].altitudeMeters > prevAlt) {
          elevGain += (tps[i].altitudeMeters - prevAlt);
        }
        prevAlt = tps[i].altitudeMeters;
      }
    }

    const avgSpeedKmh = totalTimeSec > 0 ? (dist / totalTimeSec) * 3.6 : 0;
    
    return {
      distanceKm: dist / 1000,
      totalTimeSec: totalTimeSec,
      movingTimeSec: movingTimeMs / 1000,
      avgSpeedKmh: avgSpeedKmh,
      maxSpeedKmh: maxSpeedKmh,
      elevGain: elevGain
    };
  }

  function formatDuration(sec) {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  function displayOriginalStats() {
    const stats = calcStats(state.originalTrackpoints);
    
    if (stats) {
      $('stat-distance').innerHTML = `${stats.distanceKm.toFixed(2)}<span class="stat-unit">km</span>`;
      $('stat-duration').textContent = formatDuration(stats.totalTimeSec);
      if ($('stat-moving-time')) $('stat-moving-time').textContent = formatDuration(stats.movingTimeSec);
      
      const fAvg = formatSpeedUI(stats.avgSpeedKmh);
      $('stat-avg-speed').innerHTML = `${fAvg.val}<span class="stat-unit">${fAvg.unit}</span>`;
      
      if ($('stat-max-speed')) {
        const fMax = formatSpeedUI(stats.maxSpeedKmh);
        $('stat-max-speed').innerHTML = `${fMax.val}<span class="stat-unit">${fMax.unit}</span>`;
      }
      
      $('stat-elev-gain').innerHTML = `${Math.round(stats.elevGain)}<span class="stat-unit">m</span>`;
    }
  }

  function displayModifiedPreview() {
    const tps = getModifiedTrackpoints();
    if (tps.length === 0) return;

    displayModifiedStats(tps);
    MapPreview.displayRoute(tps, 'modified');
    $('btn-generate').disabled = false;
  }

  function displayModifiedStats(tps) {
    const stats = calcStats(tps);
    if (!stats) return;

    $('mod-distance').innerHTML = `${stats.distanceKm.toFixed(2)}<span class="stat-unit">km</span>`;
    $('mod-duration').textContent = formatDuration(stats.totalTimeSec);
    $('mod-moving-time').textContent = formatDuration(stats.movingTimeSec);

    const fAvg = formatSpeedUI(stats.avgSpeedKmh);
    $('mod-avg-speed').innerHTML = `${fAvg.val}<span class="stat-unit">${fAvg.unit}</span>`;
    const fMax = formatSpeedUI(stats.maxSpeedKmh);
    $('mod-max-speed').innerHTML = `${fMax.val}<span class="stat-unit">${fMax.unit}</span>`;

    const hr = extractHRData(tps);
    $('mod-avg-hr').innerHTML = `${hr.count > 0 ? hr.avg : '--'}<span class="stat-unit">bpm</span>`;
  }

  function clearStats() {
    ['stat-distance','stat-duration','stat-moving-time','stat-avg-speed','stat-max-speed','stat-elev-gain',
     'mod-distance','mod-duration','mod-moving-time','mod-avg-speed','mod-max-speed','mod-avg-hr'].forEach(id => {
      const el = $(id);
      if(el) el.innerHTML = '--';
    });
    $('btn-generate').disabled = true;
  }

  function updateControlValue(id, text) { const el = $(id); if (el) el.textContent = text; }
  function updateStatus(text) { const el = $('status-text'); if (el) el.textContent = text; }
  function showToast(msg, type='success') {
    const t = $('toast'), i = $('toast-icon'), m = $('toast-message');
    if (!t) return;
    t.className = `toast ${type}`; i.textContent = type === 'success' ? '✓' : '✕'; m.textContent = msg;
    t.classList.add('show'); setTimeout(() => t.classList.remove('show'), 3500);
  }

  
  function bindFirebaseEvents() {
    const saveBtn = document.getElementById('rv-save-cloud');
    const nameInput = document.getElementById('rv-activity-name');
    const cloudBtn = document.getElementById('btn-cloud-routes');
    const cloudModal = document.getElementById('cloud-modal');
    const cloudClose = document.getElementById('cloud-close');
    const cloudList = document.getElementById('cloud-routes-list');

    if (saveBtn) {
      saveBtn.addEventListener('click', async () => {
        if (!window.FirebaseClient) { showToast('Firebase belum siap', 'error'); return; }
        const name = nameInput.value.trim() || 'Rute Tanpa Nama';
        saveBtn.disabled = true;
        saveBtn.textContent = 'Menyimpan...';
        try {
          await window.FirebaseClient.saveActivity(name, { ...state, stats: calcStats(state.lastGeneratedTps) });
          showToast('Tersimpan di Cloud!', 'success');
        } catch (e) {
          showToast('Gagal menyimpan', 'error'); alert('Simpan Error: ' + e.message); console.error(e);
        } finally {
          saveBtn.disabled = false;
          saveBtn.innerHTML = '&#128190; Save Cloud';
        }
      });
    }

    if (cloudBtn && cloudModal) {
      cloudBtn.addEventListener('click', async () => {
        cloudModal.style.display = 'flex';
        cloudList.innerHTML = '<p style="text-align:center;">Memuat data...</p>';
        try {
          if (!window.FirebaseClient) throw new Error('Firebase client not loaded');
          const list = await window.FirebaseClient.listActivities();
          cloudList.innerHTML = '';
          if (list.length === 0) {
            cloudList.innerHTML = '<p style="text-align:center;">Belum ada rute tersimpan.</p>';
            return;
          }
          list.forEach(item => {
            const div = document.createElement('div');
            div.className = 'cloud-row';
            const dateStr = item.createdAt.toLocaleDateString('id-ID', {day:'numeric',month:'short',year:'numeric'});
            const distStr = item.distance ? `${item.distance.toFixed(1)} km` : '';
            div.innerHTML = `
              <div class="cloud-row-info">
                <strong></strong>
                <small></small>
              </div>
              <div class="cloud-row-actions">
                <button class="btn btn-load">Muat</button>
                <button class="btn btn-delete">Hapus</button>
              </div>
            `;
            // textContent, because the name is typed by a user
            div.querySelector('strong').textContent = item.name;
            div.querySelector('small').textContent = [item.sport, distStr, dateStr].filter(Boolean).join(' • ');
            div.querySelector('.btn-load').addEventListener('click', () => loadCloudRoute(item.id));
            div.querySelector('.btn-delete').addEventListener('click', (e) => deleteCloudRoute(item.id, e.target));
            cloudList.appendChild(div);
          });
        } catch(e) {
          cloudList.innerHTML = '<p style="text-align:center;color:var(--danger)">Gagal memuat data: ' + e.message + '</p>'; console.error(e);
        }
      });
      const closeCloud = () => { cloudModal.style.display = 'none'; };
      cloudClose.addEventListener('click', closeCloud);
      cloudModal.querySelector('.review-modal-backdrop').addEventListener('click', closeCloud);
    }
  }

  async function loadCloudRoute(id) {
    try {
      showToast('Memuat rute...', 'success');
      const act = await window.FirebaseClient.getActivity(id);
      if (!act) throw new Error('rute tidak ditemukan');

      setSport(act.sport);
      MapPreview.setDrawMode(state.isDrawMode, state.sport);
      showLoadedTrack(act.tps);
      const stats = calcStats(act.tps);
      if (stats && stats.avgSpeedKmh > 0) setTargetSpeed(stats.avgSpeedKmh);
      displayModifiedStats(act.tps);

      // Show the saved data itself, so it can be downloaded again without regenerating it
      $('cloud-modal').style.display = 'none';
      state.lastGeneratedTps = act.tps;
      $('rv-activity-name').value = act.name;
      openReviewModal(act.tps);
      showToast('Rute berhasil dimuat!', 'success');
    } catch(e) {
      showToast('Gagal memuat rute: ' + e.message, 'error'); console.error(e);
    }
  }

  async function deleteCloudRoute(id, btn) {
    if (!confirm('Yakin hapus rute ini?')) return;
    try {
      btn.disabled = true;
      await window.FirebaseClient.deleteActivity(id);
      btn.closest('.cloud-row').remove();
      showToast('Rute dihapus', 'success');
    } catch(e) {
      btn.disabled = false;
      showToast('Gagal menghapus', 'error');
    }
  }

  document.addEventListener('DOMContentLoaded', init);
  return { init };
})();
