// FoodTracker Frontend — Apple-Style Minimalist UI (Metric: g, kg, ml, kcal, mg)

const RING_CIRCUMFERENCE = 2 * Math.PI * 48; // r = 48 -> 301.593

const FOOD_CATEGORIES = [
  { key: "protein", label: "Protein & Legumes" },
  { key: "grains", label: "Grains & Bakery" },
  { key: "produce", label: "Fruits & Veggies" },
  { key: "dairy", label: "Dairy" },
  { key: "pantry", label: "Nuts, Oils & Sauces" },
  { key: "meals", label: "Meals & Treats" },
  { key: "other", label: "Other" },
];

const state = {
  date: toISODate(new Date()),
  activeTab: "today",
  foods: [],
  foodCategory: "all",
  meals: [],
  dayData: null,
  dayCache: {},
  dayMutationSeq: 0,
  parsedDraft: null,
  libraryDraft: null,
  isAnalyzing: false,
  isLibraryAnalyzing: false,
  isRecording: false,
  isLibraryRecording: false,
  isTranscribing: false,
  isLibraryTranscribing: false,
  pendingPhoto: null,
  pendingLibraryPhoto: null,
  expandedLogId: null, // number | "weight" | null
  expandedFoodId: null,
  expandedMealId: null,
  recentAddedIds: new Set(),
  lastTotals: { kcal: 0, protein: 0, water: 0 },
  analyticsDays: 7,
  charts: { weight: null, kcal: null, protein: null },
};

function toISODate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function shiftDate(iso, deltaDays) {
  const [y, m, d] = iso.split("-").map(Number);
  return toISODate(new Date(y, m - 1, d + deltaDays));
}

function formatDateNice(iso) {
  const today = toISODate(new Date());
  const yesterday = shiftDate(today, -1);
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  const short = dt.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  if (iso === today) return `Today · ${short}`;
  if (iso === yesterday) return `Yesterday · ${short}`;
  const weekday = dt.toLocaleDateString("en-GB", { weekday: "short" });
  return `${weekday}, ${short}`;
}

function syncDateDisplay() {
  const el = document.getElementById("date-display");
  if (el) el.textContent = formatDateNice(state.date);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showToast(msg, isError = false) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.className = `fixed top-4 z-50 px-4 py-2 rounded-full text-xs font-semibold shadow-xl border backdrop-blur-md whitespace-nowrap toast-pop ${
    isError
      ? "bg-rose-50/95 text-rose-700 border-rose-200"
      : "bg-slate-900/92 text-white border-white/10"
  }`;
  el.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add("hidden"), 2200);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    cache: "no-store",
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  if (res.status === 401) {
    document.getElementById("login-overlay").classList.remove("hidden");
    throw new Error("Authentication required");
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    throw new Error((data && data.detail) || `Request failed (${res.status})`);
  }
  return data;
}

// ---------- Init ----------
async function init() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
  document.getElementById("date-picker").value = state.date;
  syncDateDisplay();
  syncThemeIcons();
  bindEvents();

  try {
    const auth = await api("/api/auth/status");
    if (auth.auth_enabled && !auth.authenticated) {
      document.getElementById("login-overlay").classList.remove("hidden");
      return;
    }
    await refreshAll();
  } catch (err) {
    showToast(err.message, true);
  }
}

let _lastSyncAt = 0;
let _openedTodayISO = toISODate(new Date());

async function syncOnResume() {
  if (document.visibilityState === "hidden") return;
  if (state.isRecording || state.isLibraryRecording) return;
  const now = Date.now();
  if (now - _lastSyncAt < 3000) return;
  _lastSyncAt = now;

  // If the app stayed open past midnight while on Today, advance to the new Today
  const realToday = toISODate(new Date());
  if (realToday !== _openedTodayISO) {
    if (state.date === _openedTodayISO) {
      state.date = realToday;
      const picker = document.getElementById("date-picker");
      if (picker) picker.value = state.date;
      syncDateDisplay();
    }
    _openedTodayISO = realToday;
  }

  // Clear stale cached adjacent days and silently refresh from server
  state.dayCache = state.dayData ? { [state.date]: state.dayData } : {};
  await refreshAll();
}

async function refreshAll() {
  _lastSyncAt = Date.now();
  await Promise.all([loadDay(), loadFoods(document.getElementById("food-search")?.value || ""), loadMeals()]);
  if (state.activeTab === "trends") await loadAnalytics();
}

function bindEvents() {
  // Login
  document.getElementById("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const pw = document.getElementById("login-password").value;
    const errEl = document.getElementById("login-error");
    errEl.classList.add("hidden");
    try {
      await api("/api/auth/login", { method: "POST", body: JSON.stringify({ password: pw }) });
      document.getElementById("login-overlay").classList.add("hidden");
      await refreshAll();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    }
  });

  // Theme toggle (mobile header + desktop sidebar)
  const toggleTheme = () => {
    const isDark = document.documentElement.getAttribute("data-theme") === "dark";
    const next = isDark ? "light" : "dark";
    if (next === "dark") {
      document.documentElement.setAttribute("data-theme", "dark");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
    localStorage.setItem("ft_theme", next);
    syncThemeIcons();
    if (state.activeTab === "trends") loadAnalytics();
  };
  document.getElementById("theme-toggle-btn").addEventListener("click", toggleTheme);
  const desktopThemeBtn = document.getElementById("desktop-theme-toggle-btn");
  if (desktopThemeBtn) desktopThemeBtn.addEventListener("click", toggleTheme);

  // Top Segmented Tabs
  document.querySelectorAll(".tab-pill").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // Date switcher
  const picker = document.getElementById("date-picker");
  const syncTodayBtn = () => {
    const isToday = state.date === toISODate(new Date());
    document.getElementById("today-jump-btn").classList.toggle("hidden", isToday);
    syncDateDisplay();
  };
  picker.addEventListener("change", () => {
    if (picker.value) {
      state.date = picker.value;
      state.expandedLogId = null;
      syncTodayBtn();
      loadDay();
    }
  });
  document.getElementById("prev-day-btn").addEventListener("click", () => {
    state.date = shiftDate(state.date, -1);
    picker.value = state.date;
    state.expandedLogId = null;
    syncTodayBtn();
    loadDay();
  });
  document.getElementById("next-day-btn").addEventListener("click", () => {
    state.date = shiftDate(state.date, 1);
    picker.value = state.date;
    state.expandedLogId = null;
    syncTodayBtn();
    loadDay();
  });
  document.getElementById("today-jump-btn").addEventListener("click", () => {
    state.date = toISODate(new Date());
    picker.value = state.date;
    state.expandedLogId = null;
    syncTodayBtn();
    loadDay();
  });

  // Toggle secondary nutrients
  document.getElementById("toggle-details-btn").addEventListener("click", () => {
    const box = document.getElementById("more-nutrients");
    const btn = document.getElementById("toggle-details-btn");
    const hidden = box.classList.toggle("hidden");
    btn.textContent = hidden ? "More details ▾" : "Less details ▴";
  });
  const trendsToggleBtn = document.getElementById("toggle-trends-details-btn");
  if (trendsToggleBtn) {
    trendsToggleBtn.addEventListener("click", () => {
      const box = document.getElementById("more-trend-nutrients");
      const hidden = box.classList.toggle("hidden");
      trendsToggleBtn.textContent = hidden ? "More details ▾" : "Less details ▴";
    });
  }

  // AI Add / Parse + Native Gemini Voice Recording + Photo Attachment
  document.getElementById("parse-btn").addEventListener("click", handleParseFood);
  document.getElementById("voice-rec-btn").addEventListener("click", toggleVoiceRecording);
  document.getElementById("chat-photo-btn").addEventListener("click", () => {
    clearTimeout(_chatBlurTimer);
    document.getElementById("chat-photo-input").click();
  });
  document.getElementById("chat-photo-input").addEventListener("change", (e) => handlePhotoSelected(e, false));
  document.getElementById("chat-photo-remove-btn").addEventListener("click", () => clearPendingPhoto(false));
  document.getElementById("chat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) handleParseFood();
  });
  document.getElementById("cancel-parsed-btn").addEventListener("click", () => {
    state.parsedDraft = null;
    syncAddButtonLabel();
    collapseParsedPreview();
  });
  document.getElementById("confirm-parsed-btn").addEventListener("click", confirmParsedItems);

  // Quick Empty Entry (kcal + protein) — opened via Quick Nutrition pill
  document.getElementById("empty-entry-form").addEventListener("submit", submitEmptyEntry);
  document.getElementById("number-edit-form").addEventListener("submit", submitNumberEdit);
  document.getElementById("edit-mode-pieces").addEventListener("click", () => setNumberEditMode("pieces"));
  document.getElementById("edit-mode-grams").addEventListener("click", () => setNumberEditMode("grams"));
  document.getElementById("number-edit-input").addEventListener("input", syncNumberEditHint);
  document.getElementById("number-step-minus").addEventListener("click", () => {
    const inp = document.getElementById("number-edit-input");
    const step = _numberEditState.mode === "pieces" ? 1 : 10;
    const next = Math.max(step === 1 ? 0.5 : 5, (parseFloat(inp.value) || 0) - step);
    inp.value = Math.round(next * 10) / 10;
    syncNumberEditHint();
  });
  document.getElementById("number-step-plus").addEventListener("click", () => {
    const inp = document.getElementById("number-edit-input");
    const step = _numberEditState.mode === "pieces" ? 1 : 10;
    const next = (parseFloat(inp.value) || 0) + step;
    inp.value = Math.round(next * 10) / 10;
    syncNumberEditHint();
  });
  document.getElementById("chat-clear-btn").addEventListener("click", () => {
    const inp = document.getElementById("chat-input");
    abortActiveParse();
    _parseSeq++;
    inp.value = "";
    resetTextareaHeight(inp);
    clearPendingPhoto(false);
    state.parsedDraft = null;
    state.isAnalyzing = false;
    syncAddButtonLabel();
    syncChatClearBtn();
    setComposerState("idle");
    const parseBtn = document.getElementById("parse-btn");
    if (parseBtn) parseBtn.disabled = false;
    collapseParsedPreview();
    setComposerExpanded("composer-row", false);
  });
  document.getElementById("chat-input").addEventListener("focus", () => {
    clearTimeout(_chatBlurTimer);
    setComposerExpanded("composer-row", true);
    autoGrowTextarea(document.getElementById("chat-input"));
  });
  document.getElementById("chat-input").addEventListener("blur", () => {
    clearTimeout(_chatBlurTimer);
    _chatBlurTimer = setTimeout(() => {
      const inp = document.getElementById("chat-input");
      const recording = _mediaRecorder && _mediaRecorder.state === "recording";
      if (!inp.value.trim() && !state.pendingPhoto && !state.parsedDraft && !state.isAnalyzing && !state.isTranscribing && !recording) {
        setComposerExpanded("composer-row", false);
        resetTextareaHeight(inp);
      }
    }, 160);
  });
  document.getElementById("chat-input").addEventListener("input", () => {
    const inp = document.getElementById("chat-input");
    if (inp.placeholder !== "What did you eat?") {
      inp.placeholder = "What did you eat?";
    }
    if (inp.value.length) setComposerExpanded("composer-row", true);
    autoGrowTextarea(inp);
    const parseBtn = document.getElementById("parse-btn");
    if (parseBtn && parseBtn.disabled && inp.value.trim()) {
      parseBtn.disabled = false;
    }
    syncChatClearBtn();
    if (!inp.value.trim() && !state.parsedDraft && !state.isAnalyzing) syncAddButtonLabel();
  });

  // Quick Weight prompt from Today header
  document.getElementById("quick-add-weight-btn").addEventListener("click", () => {
    const cur = state.dayData && state.dayData.weight_kg != null ? String(state.dayData.weight_kg) : "";
    editDayWeight(cur);
  });

  // Log from Library
  document.getElementById("open-manual-log-btn").addEventListener("click", () => openQuickLogModal());
  document.getElementById("quick-log-search").addEventListener("input", (e) => renderQuickLogOptions(e.target.value));
  document.getElementById("quick-log-food-select").addEventListener("change", () => {
    const chosen = state.foods.find((f) => f.id === Number(document.getElementById("quick-log-food-select").value));
    if (chosen) document.getElementById("quick-log-grams").value = chosen.default_serving_g;
    updateQuickLogPreview();
  });
  document.getElementById("quick-log-grams").addEventListener("input", updateQuickLogPreview);
  document.getElementById("quick-log-form").addEventListener("submit", submitQuickLog);

  // Foods Library
  document.getElementById("food-search").addEventListener("input", (e) => loadFoods(e.target.value));
  document.getElementById("new-food-btn").addEventListener("click", () => openFoodModal());
  document.getElementById("food-form").addEventListener("submit", submitFoodForm);
  document.getElementById("autofill-btn").addEventListener("click", handleAutofillFood);
  document.getElementById("library-parse-btn").addEventListener("click", handleLibraryParse);
  document.getElementById("lib-voice-btn").addEventListener("click", toggleLibraryVoice);
  document.getElementById("lib-photo-btn").addEventListener("click", () => {
    clearTimeout(_libBlurTimer);
    document.getElementById("lib-photo-input").click();
  });
  document.getElementById("lib-photo-input").addEventListener("change", (e) => handlePhotoSelected(e, true));
  document.getElementById("lib-photo-remove-btn").addEventListener("click", () => clearPendingPhoto(true));
  document.getElementById("library-chat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) handleLibraryParse();
  });
  document.getElementById("lib-clear-btn").addEventListener("click", () => {
    const inp = document.getElementById("library-chat-input");
    abortActiveLibraryParse();
    _libParseSeq++;
    inp.value = "";
    resetTextareaHeight(inp);
    clearPendingPhoto(true);
    state.libraryDraft = null;
    state.isLibraryAnalyzing = false;
    syncLibraryAddLabel();
    syncLibraryClearBtn();
    setLibraryComposerState("idle");
    const libBtn = document.getElementById("library-parse-btn");
    if (libBtn) libBtn.disabled = false;
    collapseEl("library-parsed-preview");
    setComposerExpanded("lib-composer-row", false);
  });
  document.getElementById("library-chat-input").addEventListener("focus", () => {
    clearTimeout(_libBlurTimer);
    setComposerExpanded("lib-composer-row", true);
    autoGrowTextarea(document.getElementById("library-chat-input"));
  });
  document.getElementById("library-chat-input").addEventListener("blur", () => {
    clearTimeout(_libBlurTimer);
    _libBlurTimer = setTimeout(() => {
      const inp = document.getElementById("library-chat-input");
      const recording = _libMediaRecorder && _libMediaRecorder.state === "recording";
      if (!inp.value.trim() && !state.pendingLibraryPhoto && !state.libraryDraft && !state.isLibraryAnalyzing && !state.isLibraryTranscribing && !recording) {
        setComposerExpanded("lib-composer-row", false);
        resetTextareaHeight(inp);
      }
    }, 160);
  });
  document.getElementById("library-chat-input").addEventListener("input", () => {
    const inp = document.getElementById("library-chat-input");
    if (inp.placeholder !== "Add food or meal...") {
      inp.placeholder = "Add food or meal...";
    }
    if (inp.value.length) setComposerExpanded("lib-composer-row", true);
    autoGrowTextarea(inp);
    const libBtn = document.getElementById("library-parse-btn");
    if (libBtn && libBtn.disabled && inp.value.trim()) {
      libBtn.disabled = false;
    }
    syncLibraryClearBtn();
    if (!inp.value.trim() && !state.libraryDraft && !state.isLibraryAnalyzing) syncLibraryAddLabel();
  });
  document.getElementById("library-cancel-btn").addEventListener("click", () => {
    state.libraryDraft = null;
    syncLibraryAddLabel();
    collapseEl("library-parsed-preview");
  });
  document.getElementById("library-confirm-btn").addEventListener("click", confirmLibraryDraft);
  document.getElementById("salt-converter").addEventListener("input", (e) => {
    const saltG = parseFloat(e.target.value);
    if (!isNaN(saltG) && saltG >= 0) {
      document.getElementById("food-sodium-input").value = Math.round(saltG * 400);
    }
  });

  // Saved Meals
  document.getElementById("new-meal-btn").addEventListener("click", () => openMealModal());
  document.getElementById("add-meal-row-btn").addEventListener("click", () => addMealIngredientRow());
  document.getElementById("meal-form").addEventListener("submit", submitMealForm);

  // Trends range switcher
  document.querySelectorAll(".range-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.analyticsDays = Number(btn.dataset.range);
      document.querySelectorAll(".range-btn").forEach((b) => {
        b.className = b === btn
          ? "range-btn px-3.5 py-1 rounded-full text-xs font-semibold bg-white text-[#161614] shadow-xs"
          : "range-btn px-3.5 py-1 rounded-full text-xs font-semibold text-[#6f6e68]";
      });
      _selectedChartIdx.kcal = null;
      _selectedChartIdx.protein = null;
      _selectedChartIdx.weight = null;
      _selectedChartIdx.water = null;
      loadAnalytics();
    });
  });

  // Auto-sync when switching back to the tab / window or reopening the mobile PWA
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") syncOnResume();
  });
  window.addEventListener("focus", syncOnResume);
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) syncOnResume();
  });

  // Gentle 15s background sync while visible (so side-by-side desktop + phone stay in sync automatically)
  // Trends exclude the current day, so don't poll/reanimate them on a timer.
  setInterval(() => {
    if (document.visibilityState !== "visible") return;
    if (state.isRecording || state.isLibraryRecording || _openSwipeEl) return;
    if (state.activeTab === "today") {
      loadDay();
    } else if (state.activeTab === "foods") {
      loadFoods(document.getElementById("food-search")?.value || "");
      loadMeals();
    }
  }, 15000);

  // Goals
  document.getElementById("goals-form").addEventListener("submit", submitGoals);
}

function switchTab(tab) {
  state.activeTab = tab;
  ["today", "foods", "trends", "goals"].forEach((t) => {
    document.getElementById(`tab-${t}`).classList.toggle("hidden", t !== tab);
  });
  document.querySelectorAll(".tab-pill").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
  });
  if (tab === "trends") {
    loadAnalytics();
  } else if (tab === "goals") {
    loadGoalsForm();
  } else if (tab === "foods") {
    loadFoods(document.getElementById("food-search").value);
    loadMeals();
  } else if (tab === "today") {
    loadDay();
  }
}

// ---------- Rings, Smooth Count-Up & Day Dashboard ----------
function animateNumber(el, from, to, decimals = 0, duration = 640) {
  if (!el) return;
  if (el._animRafId) {
    cancelAnimationFrame(el._animRafId);
    el._animRafId = null;
  }
  if (Math.abs(to - from) < 0.01) {
    el.textContent = decimals > 0 ? to.toFixed(decimals) : Math.round(to);
    return;
  }
  const start = performance.now();
  function frame(now) {
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - t, 3); // easeOutCubic
    const val = from + (to - from) * eased;
    el.textContent = decimals > 0 ? val.toFixed(decimals) : Math.round(val);
    if (t < 1) {
      el._animRafId = requestAnimationFrame(frame);
    } else {
      el._animRafId = null;
    }
  }
  el._animRafId = requestAnimationFrame(frame);
}

function popRing(ringCircleId) {
  const circle = document.getElementById(ringCircleId);
  const wrap = circle && circle.closest(".relative");
  if (!wrap) return;
  wrap.classList.remove("ring-pop");
  void wrap.offsetWidth;
  wrap.classList.add("ring-pop");
}

function setMacroKcalRing(totals, kcalTarget) {
  const C = RING_CIRCUMFERENCE;
  const totalKcal = Math.max(0, totals.kcal || 0);
  setRing("ring-kcal", totalKcal, kcalTarget, "url(#grad-kcal)", "url(#grad-kcal-over)");

  const fillRatio = kcalTarget > 0 ? Math.min(1, totalKcal / kcalTarget) : 0;
  const fillLen = fillRatio * C;
  const div1 = document.getElementById("ring-kcal-div-1");
  const div2 = document.getElementById("ring-kcal-div-2");
  const clearDiv = (el) => {
    if (!el) return;
    el.setAttribute("stroke-dasharray", `0 ${C.toFixed(2)}`);
    el.setAttribute("stroke-dashoffset", "0");
  };
  const placeDiv = (el, pos) => {
    if (!el) return;
    if (pos <= 7 || pos >= fillLen - 7) { clearDiv(el); return; }
    const notchW = 2.4;
    el.setAttribute("stroke-dasharray", `${notchW} ${(C - notchW).toFixed(2)}`);
    el.setAttribute("stroke-dashoffset", (-(pos - notchW / 2)).toFixed(2));
  };

  if (fillLen <= 16) {
    clearDiv(div1);
    clearDiv(div2);
    return;
  }

  const pK = Math.max(0, (totals.protein_g || 0) * 4);
  const cK = Math.max(0, (totals.carbs_g || 0) * 4);
  const fK = Math.max(0, (totals.fat_g || 0) * 9);
  const macroSum = pK + cK + fK;
  if (macroSum <= 0.1) {
    clearDiv(div1);
    clearDiv(div2);
    return;
  }

  const denom = totalKcal > macroSum * 1.05 ? totalKcal : macroSum;
  const pEnd = (pK / denom) * fillLen;
  const cEnd = ((pK + cK) / denom) * fillLen;
  placeDiv(div1, pEnd);
  placeDiv(div2, cEnd);
}

function setMacroBar(barId, current, target) {
  const el = document.getElementById(barId);
  if (!el) return;
  const pct = target > 0 ? Math.min(100, Math.max(0, (current / target) * 100)) : 0;
  el.style.width = `${pct.toFixed(1)}%`;
}

function setRing(id, current, target, strokeVal, overStroke = null) {
  const el = document.getElementById(id);
  const ratio = target > 0 ? Math.min(1, Math.max(0, current / target)) : 0;
  el.style.strokeDashoffset = (RING_CIRCUMFERENCE * (1 - ratio)).toFixed(2);
  if (overStroke && current > target * 1.05) {
    el.setAttribute("stroke", overStroke);
  } else {
    el.setAttribute("stroke", strokeVal);
  }
}

async function prefetchDay(iso) {
  if (state.dayCache[iso]) return;
  try {
    const data = await api(`/api/day/${iso}`);
    state.dayCache[iso] = data;
  } catch {
    // ignore background prefetch errors
  }
}

async function loadDay() {
  const targetDate = state.date;
  const seqAtStart = state.dayMutationSeq;
  // 0ms instant render from cache when switching to a cached day
  const cached = state.dayCache[targetDate];
  if (cached && cached !== state.dayData) {
    state.dayData = cached;
    renderDay(cached);
  }
  try {
    const data = await api(`/api/day/${targetDate}`);
    // Ignore stale GET responses if a local optimistic mutation occurred while this request was in flight
    if (state.dayMutationSeq !== seqAtStart) return;
    const prevJson = state.dayData && state.date === targetDate ? JSON.stringify(state.dayData) : "";
    state.dayCache[targetDate] = data;
    if (state.date === targetDate) {
      state.dayData = data;
      if (JSON.stringify(data) !== prevJson) {
        renderDay(data);
      }
    }
    // Quietly prefetch adjacent days so ‹ and › feel 0ms instant
    prefetchDay(shiftDate(targetDate, -1));
    prefetchDay(shiftDate(targetDate, 1));
  } catch (err) {
    if (!cached) showToast(err.message, true);
  }
}

const PIECE_LABEL_RE = /\b(stück|stk\.?|ei|scheibe|scoop|riegel|bar|packung|dose|mittelgroße|piece|slice|roll|pack|can)\b/i;

function getPieceWeight(foodId) {
  if (!foodId) return null;
  const f = state.foods.find((x) => x.id === foodId);
  if (!f || !f.default_serving_g || f.default_serving_g === 100) return null;
  // Only treat as a countable piece if the serving label actually describes a piece/unit
  if (!PIECE_LABEL_RE.test(f.default_serving_label || "")) return null;
  return f.default_serving_g;
}

function formatAmountLabel(grams, foodId) {
  if (!grams || grams <= 0) return "";
  const pw = getPieceWeight(foodId);
  if (pw) {
    const count = Math.round((grams / pw) * 10) / 10;
    if (count >= 0.5 && Math.abs(count - Math.round(count * 2) / 2) < 0.08) {
      return `${count}× (${Math.round(grams)} g)`;
    }
  }
  return `${grams} g`;
}

function renderDay(data) {
  const t = data.totals;
  const g = data.goals;

  // Calories Ring (smooth count-up + pop on increase)
  const prevK = state.lastTotals.kcal;
  const newK = Math.round(t.kcal);
  animateNumber(document.getElementById("sum-kcal"), prevK, newK, 0);
  if (newK > prevK) popRing("ring-kcal");
  state.lastTotals.kcal = newK;

  document.getElementById("goal-kcal").textContent = Math.round(g.kcal_target);
  setMacroKcalRing(t, g.kcal_target);
  const remKcal = Math.round(g.kcal_target - t.kcal);
  const remKcalEl = document.getElementById("remaining-kcal");
  if (remKcal >= 0) {
    remKcalEl.textContent = `${remKcal} left`;
    remKcalEl.className = "text-xs font-semibold text-orange-500 mt-0.5";
  } else {
    remKcalEl.textContent = `${Math.abs(remKcal)} over`;
    remKcalEl.className = "text-xs font-semibold text-rose-600 mt-0.5";
  }

  // Protein Ring
  const prevP = state.lastTotals.protein;
  const newP = Math.round(t.protein_g);
  animateNumber(document.getElementById("sum-protein"), prevP, newP, 0);
  if (newP > prevP) popRing("ring-protein");
  state.lastTotals.protein = newP;

  document.getElementById("goal-protein").textContent = Math.round(g.protein_g_target);
  setRing("ring-protein", t.protein_g, g.protein_g_target, "url(#grad-protein)");
  const remProt = Math.round(g.protein_g_target - t.protein_g);
  document.getElementById("remaining-protein").textContent = remProt > 0 ? `${remProt} g left` : "Goal hit ✓";

  // Water Ring
  const prevW = state.lastTotals.water;
  const newW = data.water_ml / 1000;
  animateNumber(document.getElementById("sum-water-l"), prevW, newW, 2);
  if (newW > prevW) popRing("ring-water");
  state.lastTotals.water = newW;

  const goalWaterEl = document.getElementById("goal-water-l");
  if (goalWaterEl) goalWaterEl.textContent = (g.water_ml_target / 1000).toFixed(1);
  setRing("ring-water", data.water_ml, g.water_ml_target, "url(#grad-water)");

  // Secondary details + sleek macro progress bars (including KCAL & Protein straight bars)
  const barKcalVal = document.getElementById("bar-kcal-val");
  if (barKcalVal) barKcalVal.textContent = Math.round(t.kcal);
  setMacroBar("bar-kcal", t.kcal, g.kcal_target);

  const barProtVal = document.getElementById("bar-protein-val");
  if (barProtVal) barProtVal.textContent = Math.round(t.protein_g);
  setMacroBar("bar-protein", t.protein_g, g.protein_g_target);

  document.getElementById("sum-carbs").textContent = Math.round(t.carbs_g);
  document.getElementById("goal-carbs").textContent = Math.round(g.carbs_g_target || 250);
  setMacroBar("bar-carbs", t.carbs_g, g.carbs_g_target || 250);

  document.getElementById("sum-fat").textContent = Math.round(t.fat_g);
  document.getElementById("goal-fat").textContent = Math.round(g.fat_g_target || 70);
  setMacroBar("bar-fat", t.fat_g, g.fat_g_target || 70);

  document.getElementById("sum-fiber").textContent = t.fiber_g.toFixed(1);
  document.getElementById("goal-fiber").textContent = Math.round(g.fiber_g_target || 30);
  setMacroBar("bar-fiber", t.fiber_g, g.fiber_g_target || 30);

  document.getElementById("sum-sugar").textContent = Math.round(t.sugar_g);
  document.getElementById("goal-sugar").textContent = Math.round(g.sugar_g_target || 50);
  setMacroBar("bar-sugar", t.sugar_g, g.sugar_g_target || 50);

  document.getElementById("sum-sodium").textContent = Math.round(t.sodium_mg);
  document.getElementById("goal-sodium").textContent = Math.round(g.sodium_mg_target || 2300);
  setMacroBar("bar-sodium", t.sodium_mg, g.sodium_mg_target || 2300);

  // Auto-adapting Quick Add pills (single horizontal swipeable row)
  const strip = document.getElementById("quick-foods-strip");
  const quickNutrPill = `<button onclick="openEmptyEntryModal()" class="pill-quick !border-sky-300/60 !text-sky-700">+ Quick Nutrition</button>`;
  const mealPills = (data.quick_meals || []).map(
    (m) => `<button onclick="logMealTemplate(${m.id}, this)" class="pill-quick">+ ${escapeHtml(m.name)}</button>`
  );
  const foodPills = (data.quick_foods || []).slice(0, 5).map(
    (f) => `<button onclick="openQuickLogModal(${f.id})" class="pill-quick">+ ${escapeHtml(f.name)}</button>`
  );
  strip.innerHTML = [quickNutrPill, ...mealPills, ...foodPills].join("");

  // Today's Flat Log + Separated Water & Weight Rows at Bottom
  const container = document.getElementById("day-logs-container");
  const hasLogs = data.logs.length > 0;
  const hasWater = (data.water_ml || 0) > 0;
  const hasWeight = data.weight_kg != null;

  if (!hasLogs && !hasWater && !hasWeight) {
    container.innerHTML = `<div class="p-7 text-center text-sm text-slate-400 font-medium">Nothing logged yet</div>`;
    return;
  }

  // Group consecutive items that share a "Meal: <name>" tag into one clean collapsible row
  const groupedEntries = [];
  for (const item of data.logs) {
    const isMealItem = item.notes && item.notes.startsWith("Meal: ");
    const mealName = isMealItem ? item.notes.slice(6).trim() : null;
    const prev = groupedEntries[groupedEntries.length - 1];
    if (isMealItem && prev && prev.type === "meal" && prev.mealName === mealName) {
      prev.items.push(item);
    } else if (isMealItem) {
      groupedEntries.push({ type: "meal", key: `meal-${item.id}`, mealName, items: [item] });
    } else {
      groupedEntries.push({ type: "single", item });
    }
  }

  const foodHeaderHtml = hasLogs
    ? `<div class="cat-card-header px-3.5 lg:px-4 py-1 flex items-center justify-between gap-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400 border-b border-slate-100">
        <span>Item</span>
        <div class="flex items-center gap-2 lg:gap-4 shrink-0">
          <span class="hidden lg:inline-block w-24 text-right">Amount</span>
          <span class="w-10 text-right">kcal</span>
          <span class="w-9 text-right">Prot</span>
        </div>
      </div>`
    : "";

  const formatProtCell = (p) => {
    const rounded = Math.round(p);
    if (rounded >= 10) return `<span class="w-9 text-right font-semibold text-indigo-500">${rounded}g</span>`;
    if (rounded > 0) return `<span class="w-9 text-right text-slate-400">${rounded}g</span>`;
    return `<span class="w-9 text-right text-slate-300">—</span>`;
  };

  const foodRowsHtml = groupedEntries
    .map((entry) => {
      if (entry.type === "meal") {
        const expanded = state.expandedLogId === entry.key;
        const totKcal = Math.round(entry.items.reduce((s, x) => s + x.kcal, 0));
        const totProt = Math.round(entry.items.reduce((s, x) => s + x.protein_g, 0));
        const idsJson = JSON.stringify(entry.items.map((x) => x.id));
        const isFresh = entry.items.some((x) => state.recentAddedIds.has(x.id));
        return `
          <div data-row-key="${entry.key}" class="swipe-item ${isFresh ? "row-enter" : ""}">
            <button type="button" class="swipe-delete-bg" onclick='event.stopPropagation(); deleteLogGroup(${idsJson}, "${entry.key}")'>Delete</button>
            <div class="swipe-content log-row px-3.5 py-[7px] lg:px-4 lg:py-[6px]" onclick="handleRowClick('${entry.key}', this)">
            <div class="flex items-center justify-between gap-2">
              <div class="min-w-0 flex-1 lg:flex lg:items-baseline lg:gap-2">
                <div class="text-[13.5px] lg:text-[13px] font-medium text-slate-900 leading-snug truncate">${escapeHtml(entry.mealName)}</div>
                <div class="text-[11.5px] font-normal text-slate-400 leading-tight mt-px lg:mt-0 truncate">
                  <span class="whitespace-nowrap">${entry.items.length} items ${expanded ? "▴" : "▾"}</span><span class="lg:hidden"> · ${entry.items.map((x) => `${escapeHtml(x.food_name)} (${x.grams}g)`).join(" · ")}</span>
                </div>
              </div>
              <div class="flex items-center gap-2 lg:gap-4 shrink-0 tabular-nums text-[13px] lg:text-[12.5px]">
                <span class="hidden lg:inline-block w-24 text-right text-xs text-slate-400">Meal</span>
                <span class="w-10 text-right font-semibold text-slate-900">${totKcal}</span>
                ${formatProtCell(totProt)}
              </div>
            </div>
            ${
              expanded
                ? `<div class="mt-3 pt-2.5 border-t border-slate-100 space-y-2" onclick="event.stopPropagation()">
                    ${entry.items
                      .map(
                        (sub) => `
                      <div class="flex items-center justify-between gap-2 pl-2.5 py-1 border-l-2 border-slate-200 text-xs">
                        <div class="min-w-0">
                          <span class="font-semibold text-slate-800">${escapeHtml(sub.food_name)}</span>
                          <span class="text-slate-400 ml-1">${sub.grams} g · ${Math.round(sub.kcal)} kcal · ${Math.round(sub.protein_g)}g P</span>
                        </div>
                        <div class="flex items-center gap-1.5 shrink-0">
                          <button onclick="editLogGrams(${sub.id}, ${sub.grams}, ${sub.food_id || 'null'})" class="btn-soft !py-2 !px-3.5 text-xs">Edit</button>
                          <button onclick="deleteLog(${sub.id})" class="btn-soft !py-2 !px-3 text-xs !text-rose-600 hover:!bg-rose-50">✕</button>
                        </div>
                      </div>`
                      )
                      .join("")}
                    <div class="flex justify-end pt-2">
                      <button onclick='deleteLogGroup(${idsJson}, "${entry.key}")' class="btn-soft row-action-btn !text-rose-600 hover:!bg-rose-50">Delete meal</button>
                    </div>
                  </div>`
                : ""
            }
            </div>
          </div>`;
      }

      const item = entry.item;
      const expanded = state.expandedLogId === item.id;
      const gramsText = formatAmountLabel(item.grams, item.food_id);
      const isFresh = state.recentAddedIds.has(item.id);
      const linkedFood = item.food_id ? state.foods.find((f) => f.id === item.food_id) : null;
      const brandClean = linkedFood && linkedFood.brand ? linkedFood.brand.trim() : "";
      const brandInfo = brandClean && !/^(generic|generic de|generic eu|fresh)$/i.test(brandClean) ? brandClean : "";
      return `
        <div data-row-key="log-${item.id}" class="swipe-item ${isFresh ? "row-enter" : ""}">
          <button type="button" class="swipe-delete-bg" onclick="event.stopPropagation(); deleteLog(${item.id})">Delete</button>
          <div class="swipe-content log-row px-3.5 py-[7px] lg:px-4 lg:py-[6px]" onclick="handleRowClick(${item.id}, this)">
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0 flex-1">
              <div class="text-[13.5px] lg:text-[13px] font-medium text-slate-900 leading-snug truncate">${escapeHtml(item.food_name)}</div>
              ${gramsText ? `<div class="lg:hidden text-[11.5px] font-normal text-slate-400 leading-tight mt-px">${gramsText}</div>` : ""}
            </div>
            <div class="flex items-center gap-2 lg:gap-4 shrink-0 tabular-nums text-[13px] lg:text-[12.5px]">
              <span class="hidden lg:inline-block w-24 text-right text-xs text-slate-400 truncate">${gramsText || "—"}</span>
              <span class="w-10 text-right font-semibold text-slate-900">${Math.round(item.kcal)}</span>
              ${formatProtCell(item.protein_g)}
            </div>
          </div>
          ${
            expanded
              ? `<div class="mt-3 pt-3 border-t border-slate-100 space-y-3 text-xs text-slate-500" onclick="event.stopPropagation()">
                  ${brandInfo ? `<div class="font-semibold text-slate-600">Brand: ${escapeHtml(brandInfo)}</div>` : ""}
                  <div class="font-medium">C ${item.carbs_g}g · F ${item.fat_g}g · Fiber ${item.fiber_g}g · Sugar ${item.sugar_g}g · Na ${Math.round(item.sodium_mg)}mg</div>
                  <div class="grid grid-cols-2 gap-2.5">
                    ${
                      item.grams > 0
                        ? `<button onclick="editLogGrams(${item.id}, ${item.grams}, ${item.food_id || 'null'})" class="btn-soft row-action-btn w-full">Edit</button>`
                        : `<div></div>`
                    }
                    <button onclick="deleteLog(${item.id})" class="btn-soft row-action-btn w-full !text-rose-600 hover:!bg-rose-50">Delete</button>
                  </div>
                </div>`
              : ""
          }
          </div>
        </div>`;
    })
    .join("");

  let waterRowHtml = "";
  if (hasWater) {
    const waExpanded = state.expandedLogId === "water";
    waterRowHtml = `
      <div data-row-key="water" class="swipe-item ${hasLogs ? "border-t-2 border-sky-100/90" : ""}">
        <button type="button" class="swipe-delete-bg" onclick="event.stopPropagation(); deleteDayWater()">Delete</button>
        <div class="swipe-content water-row px-3.5 py-[7px] lg:px-4 lg:py-[6px]" onclick="handleRowClick('water', this)">
        <div class="flex items-center justify-between gap-3">
          <div class="flex items-center gap-2">
            <svg class="w-3.5 h-3.5 text-cyan-600 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>
            <span class="text-[13.5px] lg:text-[13px] font-medium text-slate-900">Water</span>
          </div>
          <span class="num-bold px-2.5 py-0.5 rounded-full text-xs font-bold bg-sky-100/80 text-sky-700">${data.water_ml} ml</span>
        </div>
        ${
          waExpanded
            ? `<div class="mt-3 pt-3 border-t border-sky-100 grid grid-cols-2 gap-2.5" onclick="event.stopPropagation()">
                <button onclick="editDayWater(${data.water_ml})" class="btn-soft row-action-btn w-full !bg-white">Edit</button>
                <button onclick="deleteDayWater()" class="btn-soft row-action-btn w-full !bg-white !text-rose-600 hover:!bg-rose-50">Delete</button>
              </div>`
            : ""
        }
        </div>
      </div>`;
  }

  let weightRowHtml = "";
  if (hasWeight) {
    const wExpanded = state.expandedLogId === "weight";
    weightRowHtml = `
      <div data-row-key="weight" class="swipe-item ${hasLogs && !hasWater ? "border-t-2 border-emerald-100/90" : ""}">
        <button type="button" class="swipe-delete-bg" onclick="event.stopPropagation(); deleteDayWeight()">Delete</button>
        <div class="swipe-content weight-row px-3.5 py-[7px] lg:px-4 lg:py-[6px]" onclick="handleRowClick('weight', this)">
        <div class="flex items-center justify-between gap-3">
          <div class="flex items-center gap-2">
            <svg class="w-3.5 h-3.5 text-emerald-600 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="4"/><path d="M8 10a4 4 0 0 1 8 0"/><path d="M12 10l2-2"/></svg>
            <span class="text-[13.5px] lg:text-[13px] font-medium text-slate-900">Body Weight</span>
          </div>
          <span class="num-bold px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-100/80 text-emerald-700">${Number(data.weight_kg).toFixed(2)} kg</span>
        </div>
        ${
          wExpanded
            ? `<div class="mt-3 pt-3 border-t border-emerald-100 grid grid-cols-2 gap-2.5" onclick="event.stopPropagation()">
                <button onclick="editDayWeight('${data.weight_kg}')" class="btn-soft row-action-btn w-full !bg-white">Edit</button>
                <button onclick="deleteDayWeight()" class="btn-soft row-action-btn w-full !bg-white !text-rose-600 hover:!bg-rose-50">Delete</button>
              </div>`
            : ""
        }
        </div>
      </div>`;
  }

  container.innerHTML = foodHeaderHtml + foodRowsHtml + waterRowHtml + weightRowHtml;
  state.recentAddedIds.clear();
  attachSwipeHandlers(container);
}

let _openSwipeEl = null;

function setSwipeClosed(el) {
  if (!el) return;
  el.classList.remove("swiping");
  el.style.transform = "translate3d(0px, 0, 0)";
  el.dataset.swipeOpen = "0";
  const parent = el.closest(".swipe-item");
  if (parent) {
    // Keep red background visible while row glides back over it, then hide to prevent bleed
    clearTimeout(parent._swipeHideTimer);
    parent._swipeHideTimer = setTimeout(() => {
      if (el.dataset.swipeOpen !== "1" && !el.classList.contains("swiping")) {
        parent.classList.remove("swipe-active");
      }
    }, 290);
  }
}

function closeOpenSwipe() {
  if (_openSwipeEl) {
    const target = _openSwipeEl;
    _openSwipeEl = null;
    setSwipeClosed(target);
  }
}

window.handleRowClick = function (id, el) {
  if (el && el.dataset.swipeOpen === "1") {
    closeOpenSwipe();
    return;
  }
  if (_openSwipeEl) {
    closeOpenSwipe();
    return;
  }
  toggleLogExpand(id);
};

function attachSwipeHandlers(container) {
  container.querySelectorAll(".swipe-item").forEach((item) => {
    const el = item.querySelector(".swipe-content");
    const delBtn = item.querySelector(".swipe-delete-bg");
    if (!el) return;

    // Guard Delete button so accidental finger lifts / drags NEVER delete
    if (delBtn) {
      let delStartX = 0;
      let delStartY = 0;
      delBtn.addEventListener(
        "touchstart",
        (e) => {
          if (e.touches.length !== 1) return;
          delStartX = e.touches[0].clientX;
          delStartY = e.touches[0].clientY;
        },
        { passive: true }
      );
      delBtn.addEventListener("touchend", (e) => {
        const openedAt = Number(el.dataset.swipeOpenedAt || 0);
        const dx = Math.abs(e.changedTouches[0].clientX - delStartX);
        const dy = Math.abs(e.changedTouches[0].clientY - delStartY);
        // Must be clearly open, settled for >=160ms, and a stationary tap (<10px move)
        if (el.dataset.swipeOpen !== "1" || Date.now() - openedAt < 160 || dx > 10 || dy > 10) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        delBtn.click();
      });
    }

    let startX = 0;
    let startY = 0;
    let startTime = 0;
    let curX = 0;
    let lastX = 0;
    let isHoriz = null;

    el.addEventListener(
      "touchstart",
      (e) => {
        if (e.touches.length !== 1) return;
        if (_openSwipeEl && _openSwipeEl !== el) closeOpenSwipe();
        clearTimeout(item._swipeHideTimer);
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        startTime = Date.now();
        curX = el.dataset.swipeOpen === "1" ? -88 : 0;
        lastX = curX;
        isHoriz = null;
      },
      { passive: true }
    );

    el.addEventListener(
      "touchmove",
      (e) => {
        if (e.touches.length !== 1) return;
        const dx = e.touches[0].clientX - startX;
        const dy = e.touches[0].clientY - startY;
        if (isHoriz === null) {
          if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
          isHoriz = Math.abs(dx) > Math.abs(dy) * 1.25;
        }
        if (!isHoriz) return;
        // Lock scroll while swiping horizontally for buttery native feel
        e.preventDefault();
        const raw = curX + dx;
        // Gentle rubber-band past -88px instead of a hard stop
        const nextX = raw > 0 ? 0 : raw < -88 ? -88 + (raw + 88) * 0.25 : raw;
        lastX = nextX;
        if (nextX < -2) {
          clearTimeout(item._swipeHideTimer);
          item.classList.add("swipe-active");
        }
        el.classList.add("swiping");
        el.style.transform = `translate3d(${nextX}px, 0, 0)`;
      },
      { passive: false }
    );

    el.addEventListener("touchend", (e) => {
      if (!isHoriz) return;
      el.classList.remove("swiping");
      const dx = e.changedTouches[0].clientX - startX;
      const dt = Math.max(1, Date.now() - startTime);
      const isQuickLeftFlick = dx < -24 && dt < 230;
      const isQuickRightFlick = dx > 24 && dt < 230;

      if (!isQuickRightFlick && (lastX < -42 || isQuickLeftFlick)) {
        el.style.transform = "translate3d(-88px, 0, 0)";
        el.dataset.swipeOpen = "1";
        el.dataset.swipeOpenedAt = String(Date.now());
        clearTimeout(item._swipeHideTimer);
        item.classList.add("swipe-active");
        _openSwipeEl = el;
      } else {
        if (_openSwipeEl === el) _openSwipeEl = null;
        setSwipeClosed(el);
      }
    });

    el.addEventListener("touchcancel", () => {
      if (_openSwipeEl === el) _openSwipeEl = null;
      setSwipeClosed(el);
    });
  });
}

window.toggleLogExpand = function (id) {
  state.expandedLogId = state.expandedLogId === id ? null : id;
  if (state.dayData) renderDay(state.dayData);
};

let _numberEditCallback = null;
let _numberEditState = { pieceWeight: null, mode: "grams" };

function syncNumberEditHint() {
  const hint = document.getElementById("number-edit-hint");
  const val = parseFloat(String(document.getElementById("number-edit-input").value).replace(",", "."));
  if (!_numberEditState.pieceWeight || isNaN(val) || val <= 0) {
    hint.classList.add("hidden");
    return;
  }
  hint.classList.remove("hidden");
  if (_numberEditState.mode === "pieces") {
    hint.textContent = `= ${Math.round(val * _numberEditState.pieceWeight)} g (${_numberEditState.pieceWeight} g each)`;
  } else {
    const cnt = Math.round((val / _numberEditState.pieceWeight) * 10) / 10;
    hint.textContent = `= ${cnt}× (${_numberEditState.pieceWeight} g each)`;
  }
}

function setNumberEditMode(mode) {
  const pw = _numberEditState.pieceWeight;
  if (!pw || _numberEditState.mode === mode) return;
  const input = document.getElementById("number-edit-input");
  const cur = parseFloat(String(input.value).replace(",", ".")) || 0;
  _numberEditState.mode = mode;

  const btnP = document.getElementById("edit-mode-pieces");
  const btnG = document.getElementById("edit-mode-grams");
  const lbl = document.getElementById("number-edit-label");
  if (mode === "pieces") {
    btnP.className = "py-1.5 rounded-full text-xs font-semibold bg-white text-slate-900 shadow-xs";
    btnG.className = "py-1.5 rounded-full text-xs font-semibold text-slate-500";
    lbl.textContent = "Count (pieces)";
    input.step = "0.5";
    input.value = cur > 0 ? Math.round((cur / pw) * 10) / 10 : 1;
  } else {
    btnG.className = "py-1.5 rounded-full text-xs font-semibold bg-white text-slate-900 shadow-xs";
    btnP.className = "py-1.5 rounded-full text-xs font-semibold text-slate-500";
    lbl.textContent = "Amount (g)";
    input.step = "1";
    input.value = cur > 0 ? Math.round(cur * pw) : pw;
  }
  syncNumberEditHint();
}

function openNumberEditModal({ title, label, value, step = "1", min = "0.1", pieceWeight = null, onSave }) {
  document.getElementById("number-edit-title").textContent = title;
  const input = document.getElementById("number-edit-input");
  const modeWrap = document.getElementById("number-edit-mode-wrap");
  const minusBtn = document.getElementById("number-step-minus");
  const plusBtn = document.getElementById("number-step-plus");

  _numberEditState = { pieceWeight, mode: pieceWeight ? "pieces" : "grams" };

  if (pieceWeight) {
    modeWrap.classList.remove("hidden");
    minusBtn.classList.remove("hidden");
    plusBtn.classList.remove("hidden");
    document.getElementById("edit-mode-pieces").className = "py-1.5 rounded-full text-xs font-semibold bg-white text-slate-900 shadow-xs";
    document.getElementById("edit-mode-grams").className = "py-1.5 rounded-full text-xs font-semibold text-slate-500";
    document.getElementById("number-edit-label").textContent = "Count (pieces)";
    input.value = Math.round((Number(value) / pieceWeight) * 10) / 10;
    input.step = "0.5";
    input.min = "0.5";
  } else {
    modeWrap.classList.add("hidden");
    minusBtn.classList.add("hidden");
    plusBtn.classList.add("hidden");
    document.getElementById("number-edit-label").textContent = label;
    input.value = value ?? "";
    input.step = step;
    input.min = min;
  }

  _numberEditCallback = onSave;
  syncNumberEditHint();
  document.getElementById("number-edit-modal").classList.remove("hidden");
  setTimeout(() => {
    input.focus();
    input.select();
  }, 40);
}

window.closeNumberEditModal = function () {
  document.getElementById("number-edit-modal").classList.add("hidden");
  _numberEditCallback = null;
};

async function submitNumberEdit(e) {
  e.preventDefault();
  let val = parseFloat(String(document.getElementById("number-edit-input").value).replace(",", "."));
  if (isNaN(val) || val <= 0) return showToast("Enter a valid number", true);
  if (_numberEditState.pieceWeight && _numberEditState.mode === "pieces") {
    val = Math.round(val * _numberEditState.pieceWeight * 10) / 10;
  }
  const cb = _numberEditCallback;
  closeNumberEditModal();
  if (cb) await cb(val);
}

function recomputeDayTotals(dayData) {
  const logs = dayData.logs || [];
  dayData.totals = {
    kcal: Math.round(logs.reduce((s, x) => s + x.kcal, 0) * 10) / 10,
    protein_g: Math.round(logs.reduce((s, x) => s + x.protein_g, 0) * 10) / 10,
    carbs_g: Math.round(logs.reduce((s, x) => s + x.carbs_g, 0) * 10) / 10,
    fat_g: Math.round(logs.reduce((s, x) => s + x.fat_g, 0) * 10) / 10,
    fiber_g: Math.round(logs.reduce((s, x) => s + x.fiber_g, 0) * 10) / 10,
    sugar_g: Math.round(logs.reduce((s, x) => s + x.sugar_g, 0) * 10) / 10,
    sodium_mg: Math.round(logs.reduce((s, x) => s + x.sodium_mg, 0) * 10) / 10,
  };
}

window.editDayWeight = function (currentVal = "") {
  openNumberEditModal({
    title: "Body Weight",
    label: "Weight (kg)",
    value: currentVal,
    step: "0.05",
    min: "25",
    onSave: async (w) => {
      if (w <= 20 || w >= 350) return showToast("Enter a valid weight in kg", true);
      // Optimistic 0ms update
      const prev = state.dayData ? state.dayData.weight_kg : null;
      if (state.dayData) {
        state.dayData.weight_kg = w;
        state.expandedLogId = null;
        renderDay(state.dayData);
      }
      showToast(`${w.toFixed(2)} kg saved`);
      try {
        await api("/api/weights", {
          method: "POST",
          body: JSON.stringify({ log_date: state.date, weight_kg: w }),
        });
      } catch (err) {
        if (state.dayData) {
          state.dayData.weight_kg = prev;
          renderDay(state.dayData);
        }
        showToast(err.message, true);
      }
    },
  });
};

function animateRowExit(rowKey, onDone) {
  const el = document.querySelector(`[data-row-key="${rowKey}"]`);
  if (el) {
    el.style.maxHeight = `${el.offsetHeight}px`;
    void el.offsetHeight;
    el.classList.add("row-deleting");
    setTimeout(onDone, 210);
  } else {
    onDone();
  }
}

window.deleteDayWeight = async function () {
  const prev = state.dayData ? state.dayData.weight_kg : null;
  animateRowExit("weight", () => {
    if (state.dayData) {
      state.dayData.weight_kg = null;
      state.expandedLogId = null;
      renderDay(state.dayData);
    }
  });
  try {
    await api(`/api/weights/${state.date}`, { method: "DELETE" });
  } catch (err) {
    if (state.dayData) {
      state.dayData.weight_kg = prev;
      renderDay(state.dayData);
    }
    showToast(err.message, true);
  }
};

window.addWater = async function (ml) {
  const targetDate = state.date;
  const mySeq = ++state.dayMutationSeq;
  // Optimistic 0ms ring update
  if (state.dayData) {
    state.dayData.water_ml = Math.max(0, (state.dayData.water_ml || 0) + ml);
    if (state.dayCache[targetDate]) state.dayCache[targetDate].water_ml = state.dayData.water_ml;
    renderDay(state.dayData);
    showToast(`✓ +${ml} ml water`);
  }
  try {
    const res = await api("/api/water", {
      method: "POST",
      body: JSON.stringify({ log_date: targetDate, amount_ml: ml }),
    });
    if (res && typeof res.water_ml === "number" && state.dayMutationSeq === mySeq && state.dayData && state.date === targetDate) {
      state.dayData.water_ml = res.water_ml;
      if (state.dayCache[targetDate]) state.dayCache[targetDate].water_ml = res.water_ml;
      renderDay(state.dayData);
    }
  } catch (err) {
    await loadDay();
    showToast(err.message, true);
  }
};

window.editDayWater = function (currentMl = 0) {
  openNumberEditModal({
    title: "Water",
    label: "Amount (ml)",
    value: currentMl,
    step: "50",
    min: "0",
    onSave: async (ml) => {
      const targetDate = state.date;
      const mySeq = ++state.dayMutationSeq;
      const amt = Math.max(0, Math.round(ml));
      const prev = state.dayData ? state.dayData.water_ml : 0;
      if (state.dayData) {
        state.dayData.water_ml = amt;
        if (state.dayCache[targetDate]) state.dayCache[targetDate].water_ml = amt;
        state.expandedLogId = null;
        renderDay(state.dayData);
      }
      showToast(`✓ Water ${amt} ml`);
      try {
        await api(`/api/water/${targetDate}`, {
          method: "PUT",
          body: JSON.stringify({ log_date: targetDate, amount_ml: amt }),
        });
      } catch (err) {
        if (state.dayMutationSeq === mySeq && state.dayData && state.date === targetDate) {
          state.dayData.water_ml = prev;
          if (state.dayCache[targetDate]) state.dayCache[targetDate].water_ml = prev;
          renderDay(state.dayData);
        }
        showToast(err.message, true);
      }
    },
  });
};

window.deleteDayWater = async function () {
  const targetDate = state.date;
  const mySeq = ++state.dayMutationSeq;
  const prev = state.dayData ? state.dayData.water_ml : 0;
  animateRowExit("water", () => {
    if (state.dayData && state.date === targetDate) {
      state.dayData.water_ml = 0;
      if (state.dayCache[targetDate]) state.dayCache[targetDate].water_ml = 0;
      state.expandedLogId = null;
      renderDay(state.dayData);
    }
  });
  try {
    await api(`/api/water/${targetDate}`, { method: "DELETE" });
  } catch (err) {
    if (state.dayMutationSeq === mySeq && state.dayData && state.date === targetDate) {
      state.dayData.water_ml = prev;
      if (state.dayCache[targetDate]) state.dayCache[targetDate].water_ml = prev;
      renderDay(state.dayData);
    }
    showToast(err.message, true);
  }
};

window.editLogGrams = function (logId, currentGrams, foodId = null) {
  const pw = getPieceWeight(foodId);
  openNumberEditModal({
    title: "Edit Amount",
    label: "Amount (g)",
    value: currentGrams,
    step: "1",
    min: "1",
    pieceWeight: pw,
    onSave: async (grams) => {
      // Optimistic 0ms scale + ring update
      state.dayMutationSeq += 1;
      if (state.dayData) {
        const item = state.dayData.logs.find((x) => x.id === logId);
        if (item && item.grams > 0) {
          const ratio = grams / item.grams;
          item.grams = Math.round(grams * 10) / 10;
          item.kcal = Math.round(item.kcal * ratio * 10) / 10;
          item.protein_g = Math.round(item.protein_g * ratio * 10) / 10;
          item.carbs_g = Math.round(item.carbs_g * ratio * 10) / 10;
          item.fat_g = Math.round(item.fat_g * ratio * 10) / 10;
          item.fiber_g = Math.round(item.fiber_g * ratio * 10) / 10;
          item.sugar_g = Math.round(item.sugar_g * ratio * 10) / 10;
          item.sodium_mg = Math.round(item.sodium_mg * ratio * 10) / 10;
          recomputeDayTotals(state.dayData);
          renderDay(state.dayData);
        }
      }
      try {
        await api(`/api/logs/${logId}`, { method: "PUT", body: JSON.stringify({ grams }) });
      } catch (err) {
        await loadDay();
        showToast(err.message, true);
      }
    },
  });
};

window.deleteLog = async function (logId) {
  state.dayMutationSeq += 1;
  animateRowExit(`log-${logId}`, () => {
    if (state.dayData) {
      state.dayData.logs = state.dayData.logs.filter((x) => x.id !== logId);
      recomputeDayTotals(state.dayData);
      state.expandedLogId = null;
      renderDay(state.dayData);
    }
  });
  try {
    await api(`/api/logs/${logId}`, { method: "DELETE" });
  } catch (err) {
    await loadDay();
    showToast(err.message, true);
  }
};

window.deleteLogGroup = async function (ids, rowKey = null) {
  state.dayMutationSeq += 1;
  const idSet = new Set(ids);
  const finish = () => {
    if (state.dayData) {
      state.dayData.logs = state.dayData.logs.filter((x) => !idSet.has(x.id));
      recomputeDayTotals(state.dayData);
      state.expandedLogId = null;
      renderDay(state.dayData);
    }
  };
  if (rowKey) animateRowExit(rowKey, finish);
  else finish();
  try {
    await Promise.all(ids.map((id) => api(`/api/logs/${id}`, { method: "DELETE" })));
  } catch (err) {
    await loadDay();
    showToast(err.message, true);
  }
};

// ---------- Native Gemini Audio Voice Recording (with Live Equalizer) ----------
let _mediaRecorder = null;
let _audioChunks = [];
let _recTimer = null;
let _recSeconds = 0;
let _audioCtx = null;
let _eqAnimId = null;
let _recPeakLevel = 0;
let _eqActive = false;

function stopEqVisualizer() {
  if (_eqAnimId) cancelAnimationFrame(_eqAnimId);
  _eqAnimId = null;
  if (_audioCtx) {
    _audioCtx.close().catch(() => {});
    _audioCtx = null;
  }
  const eq = document.getElementById("voice-eq");
  if (eq) eq.classList.add("hidden");
  const icon = document.getElementById("voice-rec-icon");
  if (icon) icon.classList.remove("hidden");
}

function startEqVisualizer(stream) {
  _recPeakLevel = 0;
  _eqActive = false;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    _audioCtx = new AudioCtx();
    const src = _audioCtx.createMediaStreamSource(stream);
    const analyser = _audioCtx.createAnalyser();
    analyser.fftSize = 32;
    src.connect(analyser);
    const data = new Uint8Array(analyser.frequencyBinCount);
    const eq = document.getElementById("voice-eq");
    const bars = eq ? [...eq.querySelectorAll("span")] : [];
    const icon = document.getElementById("voice-rec-icon");
    if (icon) icon.classList.add("hidden");
    if (eq) eq.classList.remove("hidden");
    _eqActive = true;

    const tick = () => {
      analyser.getByteFrequencyData(data);
      let framePeak = 0;
      for (let j = 0; j < data.length; j++) {
        if (data[j] > framePeak) framePeak = data[j];
      }
      if (framePeak > _recPeakLevel) _recPeakLevel = framePeak;
      bars.forEach((bar, i) => {
        const v = data[i + 1] || 0;
        const h = Math.max(4, Math.min(16, 4 + (v / 255) * 14));
        bar.style.height = `${h}px`;
      });
      _eqAnimId = requestAnimationFrame(tick);
    };
    tick();
  } catch {
    // fallback silently to mic icon + timer
  }
}

let _fluidAnimId = null;

function stopFluidCanvas() {
  if (_fluidAnimId) cancelAnimationFrame(_fluidAnimId);
  _fluidAnimId = null;
}

function startFluidCanvas(canvasId = "fluid-canvas") {
  stopFluidCanvas();
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(180, canvas.clientWidth || 220);
  const h = Math.max(38, canvas.clientHeight || 42);
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  ctx.scale(dpr, dpr);

  const dark = isDarkTheme();
  const ribbons = dark
    ? [
        { c1: "rgba(56, 189, 248, 0.58)", c2: "rgba(99, 102, 241, 0.10)", crest: "rgba(186, 230, 253, 0.55)", amp: 20, freq: 0.015, speed: 0.036, phase: 0.0, yBase: 0.42 },
        { c1: "rgba(99, 102, 241, 0.52)", c2: "rgba(45, 212, 191, 0.08)", crest: "rgba(165, 180, 252, 0.45)", amp: 24, freq: 0.011, speed: -0.029, phase: 1.9, yBase: 0.56 },
        { c1: "rgba(20, 184, 166, 0.46)", c2: "rgba(56, 189, 248, 0.06)", crest: "rgba(153, 246, 228, 0.42)", amp: 16, freq: 0.019, speed: 0.025, phase: 4.0, yBase: 0.50 },
      ]
    : [
        { c1: "rgba(14, 165, 233, 0.58)", c2: "rgba(56, 189, 248, 0.08)", crest: "rgba(255, 255, 255, 0.72)", amp: 20, freq: 0.014, speed: 0.036, phase: 0.0, yBase: 0.42 },
        { c1: "rgba(79, 70, 229, 0.46)", c2: "rgba(129, 140, 248, 0.06)", crest: "rgba(199, 210, 254, 0.55)", amp: 23, freq: 0.0105, speed: -0.029, phase: 2.1, yBase: 0.56 },
        { c1: "rgba(20, 184, 166, 0.48)", c2: "rgba(45, 212, 191, 0.05)", crest: "rgba(204, 251, 241, 0.62)", amp: 16, freq: 0.018, speed: 0.026, phase: 4.1, yBase: 0.49 },
      ];

  let t = 0;
  function draw() {
    ctx.clearRect(0, 0, w, h);
    t += 1;

    // Traveling luminous energy sweep across the tank
    const sweepX = ((t * 2.4) % (w + 180)) - 90;
    const sweepGrad = ctx.createRadialGradient(sweepX, h * 0.5, 4, sweepX, h * 0.5, 110);
    sweepGrad.addColorStop(0, dark ? "rgba(56, 189, 248, 0.28)" : "rgba(14, 165, 233, 0.24)");
    sweepGrad.addColorStop(1, "rgba(56, 189, 248, 0)");
    ctx.fillStyle = sweepGrad;
    ctx.fillRect(0, 0, w, h);

    for (const r of ribbons) {
      const grad = ctx.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, r.c2);
      grad.addColorStop(0.5, r.c1);
      grad.addColorStop(1, r.c2);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(0, h);
      const pts = [];
      for (let x = 0; x <= w; x += 5) {
        const wave =
          Math.sin(x * r.freq + t * r.speed + r.phase) * r.amp +
          Math.sin(x * r.freq * 0.55 - t * r.speed * 0.72 + r.phase * 1.3) * (r.amp * 0.6) +
          Math.cos(x * r.freq * 1.4 + t * r.speed * 0.48) * (r.amp * 0.28);
        const y = h * r.yBase + wave;
        pts.push([x, y]);
        ctx.lineTo(x, y);
      }
      ctx.lineTo(w, h);
      ctx.closePath();
      ctx.fill();

      // Subtle glowing liquid crest along the wave top
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        if (i === 0) ctx.moveTo(pts[i][0], pts[i][1]);
        else ctx.lineTo(pts[i][0], pts[i][1]);
      }
      ctx.strokeStyle = r.crest;
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }
    _fluidAnimId = requestAnimationFrame(draw);
  }
  draw();
}

let _chatBlurTimer = null;
let _libBlurTimer = null;

function setComposerExpanded(rowId, expanded) {
  const row = document.getElementById(rowId);
  if (row) row.classList.toggle("is-expanded", Boolean(expanded));
}

function syncAddButtonLabel() {
  const txt = document.getElementById("parse-btn-text");
  if (!txt) return;
  if (state.isRecording) txt.textContent = "Done";
  else if (state.parsedDraft || state.isAnalyzing) txt.textContent = "Update";
  else txt.textContent = "Add";
}

function compressImageToDataUrl(file, maxDim = 1024, quality = 0.8) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const scale = maxDim / Math.max(width, height);
          width = Math.max(1, Math.round(width * scale));
          height = Math.max(1, Math.round(height * scale));
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL("image/jpeg", quality);
        resolve({ dataUrl, mimeType: "image/jpeg" });
      } catch (err) {
        reject(err);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not read image"));
    };
    img.src = url;
  });
}

function clearPendingPhoto(isLibrary = false) {
  if (isLibrary) {
    state.pendingLibraryPhoto = null;
    const inp = document.getElementById("lib-photo-input");
    if (inp) inp.value = "";
    const prev = document.getElementById("lib-photo-preview");
    if (prev) prev.classList.add("hidden");
    const btn = document.getElementById("lib-photo-btn");
    if (btn) btn.classList.remove("photo-btn-active");
    const textInp = document.getElementById("library-chat-input");
    if (textInp && !textInp.value.trim() && !state.libraryDraft && !state.isLibraryAnalyzing && document.activeElement !== textInp) {
      setComposerExpanded("lib-composer-row", false);
      resetTextareaHeight(textInp);
    }
  } else {
    state.pendingPhoto = null;
    const inp = document.getElementById("chat-photo-input");
    if (inp) inp.value = "";
    const prev = document.getElementById("chat-photo-preview");
    if (prev) prev.classList.add("hidden");
    const btn = document.getElementById("chat-photo-btn");
    if (btn) btn.classList.remove("photo-btn-active");
    const textInp = document.getElementById("chat-input");
    if (textInp && !textInp.value.trim() && !state.parsedDraft && !state.isAnalyzing && document.activeElement !== textInp) {
      setComposerExpanded("composer-row", false);
      resetTextareaHeight(textInp);
    }
  }
}

async function handlePhotoSelected(e, isLibrary = false) {
  const file = e.target && e.target.files && e.target.files[0];
  if (!file) return;
  try {
    const compressed = await compressImageToDataUrl(file, 1024, 0.8);
    if (isLibrary) {
      state.pendingLibraryPhoto = compressed;
      const thumb = document.getElementById("lib-photo-thumb");
      if (thumb) thumb.src = compressed.dataUrl;
      document.getElementById("lib-photo-preview").classList.remove("hidden");
      document.getElementById("lib-photo-btn").classList.add("photo-btn-active");
      setComposerExpanded("lib-composer-row", true);
    } else {
      state.pendingPhoto = compressed;
      const thumb = document.getElementById("chat-photo-thumb");
      if (thumb) thumb.src = compressed.dataUrl;
      document.getElementById("chat-photo-preview").classList.remove("hidden");
      document.getElementById("chat-photo-btn").classList.add("photo-btn-active");
      setComposerExpanded("composer-row", true);
    }
  } catch (err) {
    showToast(err.message || "Could not load photo", true);
  }
}

let _parseAbortCtrl = null;
let _parseSeq = 0;

function abortActiveParse() {
  if (_parseAbortCtrl) {
    _parseAbortCtrl.abort();
    _parseAbortCtrl = null;
  }
}

async function getSpeechStream() {
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
  } catch {
    return await navigator.mediaDevices.getUserMedia({ audio: true });
  }
}

function createSpeechRecorder(stream) {
  const preferredTypes = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/aac"];
  const mimeType = preferredTypes.find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || "";
  const opts = mimeType ? { mimeType, audioBitsPerSecond: 24000 } : { audioBitsPerSecond: 24000 };
  try {
    return { recorder: new MediaRecorder(stream, opts), mimeType };
  } catch {
    return { recorder: mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream), mimeType };
  }
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function autoGrowTextarea(el) {
  if (!el) return;
  el.style.height = "auto";
  const row = el.closest(".composer-row");
  const minH = row && row.classList.contains("is-expanded") ? 62 : 42;
  const maxH = 150;
  const next = Math.min(maxH, Math.max(minH, el.scrollHeight));
  el.style.height = `${next}px`;
  el.style.overflowY = el.scrollHeight > maxH ? "auto" : "hidden";
}

function resetTextareaHeight(el) {
  if (!el) return;
  el.style.height = "";
  el.style.overflowY = "hidden";
}

function syncChatClearBtn() {
  const inp = document.getElementById("chat-input");
  const btn = document.getElementById("chat-clear-btn");
  if (!inp || !btn) return;
  btn.classList.toggle("hidden", !inp.value.length);
}

function syncLibraryClearBtn() {
  const inp = document.getElementById("library-chat-input");
  const btn = document.getElementById("lib-clear-btn");
  if (!inp || !btn) return;
  btn.classList.toggle("hidden", !inp.value.length);
}

function revealTranscriptInInput(el, text) {
  const row = el.closest(".composer-row");
  if (row) row.classList.add("is-expanded");
  el.value = text;
  autoGrowTextarea(el);
  el.classList.remove("transcript-reveal");
  void el.offsetWidth;
  el.classList.add("transcript-reveal");
  syncChatClearBtn();
  syncLibraryClearBtn();
}

function setComposerState(mode, statusText = "Transcribing") {
  const frame = document.getElementById("chat-field-frame");
  const input = document.getElementById("chat-input");
  const overlay = document.getElementById("field-status-overlay");
  const label = document.getElementById("field-status-label");
  const placeholder = document.getElementById("parsed-placeholder");

  if (mode === "transcribing") {
    if (frame) {
      frame.classList.add("is-busy");
      frame.classList.remove("is-analyzing");
    }
    if (input) input.classList.add("field-whoosh");
    if (label && statusText) label.textContent = statusText;
    if (overlay) overlay.classList.remove("hidden");
    if (placeholder) placeholder.classList.remove("is-open");
    startFluidCanvas();
  } else if (mode === "analyzing") {
    stopFluidCanvas();
    if (frame) {
      frame.classList.remove("is-busy");
      frame.classList.add("is-analyzing");
    }
    if (input) input.classList.remove("field-whoosh");
    if (overlay) overlay.classList.add("hidden");
    if (placeholder) placeholder.classList.add("is-open");
  } else {
    stopFluidCanvas();
    if (frame) frame.classList.remove("is-busy", "is-analyzing");
    if (input) input.classList.remove("field-whoosh");
    if (overlay) overlay.classList.add("hidden");
    if (placeholder) placeholder.classList.remove("is-open");
  }
}

async function parseFoodText(text) {
  abortActiveParse();
  const seq = ++_parseSeq;
  const ctrl = new AbortController();
  _parseAbortCtrl = ctrl;

  const btn = document.getElementById("parse-btn");
  state.isAnalyzing = true;
  btn.disabled = false;
  syncAddButtonLabel();
  document.getElementById("parsed-preview").classList.add("hidden");
  setComposerState("analyzing");

  try {
    const body = { text, default_meal_type: "snack", log_date: state.date };
    if (state.pendingPhoto) {
      body.image_base64 = state.pendingPhoto.dataUrl;
      body.image_mime_type = state.pendingPhoto.mimeType;
    }
    const res = await api("/api/parse-food", {
      method: "POST",
      signal: ctrl.signal,
      body: JSON.stringify(body),
    });
    if (seq !== _parseSeq) return;
    const hasAnything =
      (res.items && res.items.length > 0) ||
      res.water_ml > 0 ||
      (res.weight_kg != null && res.weight_kg > 0);
    if (hasAnything) {
      state.parsedDraft = res;
      renderParsedDraft();
    } else {
      showToast("Couldn't find any food, water, or weight to add", true);
    }
  } catch (err) {
    if (err && err.name === "AbortError") return;
    if (seq === _parseSeq) showToast(err.message, true);
  } finally {
    if (seq === _parseSeq) {
      _parseAbortCtrl = null;
      state.isAnalyzing = false;
      btn.disabled = false;
      syncAddButtonLabel();
      setComposerState("idle");
    }
  }
}

async function toggleVoiceRecording() {
  clearTimeout(_chatBlurTimer);
  const btn = document.getElementById("voice-rec-btn");
  const parseBtn = document.getElementById("parse-btn");
  const label = document.getElementById("voice-rec-label");
  const chatInput = document.getElementById("chat-input");

  if (_mediaRecorder && _mediaRecorder.state === "recording") {
    _mediaRecorder.stop();
    return;
  }

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return showToast("Voice recording not supported in this browser", true);
  }

  try {
    abortActiveParse();
    const stream = await getSpeechStream();
    const { recorder, mimeType } = createSpeechRecorder(stream);
    _mediaRecorder = recorder;
    _audioChunks = [];
    _recSeconds = 0;

    _mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) _audioChunks.push(e.data);
    };

    _mediaRecorder.onstop = async () => {
      clearInterval(_recTimer);
      stopEqVisualizer();
      stream.getTracks().forEach((t) => t.stop());
      state.isRecording = false;
      btn.classList.remove("voice-recording");
      label.textContent = "";
      label.classList.add("hidden");
      btn.disabled = true;
      parseBtn.disabled = true;
      state.isTranscribing = true;
      syncAddButtonLabel();
      document.getElementById("parsed-preview").classList.add("hidden");
      setComposerState("transcribing", "Transcribing");

      let transcript = "";
      try {
        const finalMime = _mediaRecorder.mimeType || mimeType || "audio/mp4";
        const blob = new Blob(_audioChunks, { type: finalMime });
        if (blob.size < 200) {
          showToast("Recording too short", true);
          return;
        }
        if (_eqActive && _recPeakLevel < 6) {
          showToast("Didn't hear anything — try again", true);
          return;
        }
        const b64 = await blobToDataUrl(blob);
        // Stage 1: Fast speech-to-text so spoken words appear in the box right away
        const tRes = await api("/api/transcribe-audio", {
          method: "POST",
          body: JSON.stringify({
            audio_base64: b64,
            mime_type: finalMime,
            default_meal_type: "snack",
            log_date: state.date,
          }),
        });
        transcript = ((tRes && (tRes.text || tRes.transcript)) || "").trim();
        if (!transcript) {
          showToast("Didn't catch anything — try again", true);
          return;
        }
        revealTranscriptInInput(chatInput, transcript);
      } catch (err) {
        showToast(err.message, true);
        return;
      } finally {
        btn.disabled = false;
        state.isTranscribing = false;
        if (!transcript) {
          parseBtn.disabled = false;
          setComposerState("idle");
          if (!chatInput.value.trim() && document.activeElement !== chatInput) {
            setComposerExpanded("composer-row", false);
            resetTextareaHeight(chatInput);
          }
        }
      }

      // Stage 2: Analyze items in the preview below while the transcript stays visible & editable
      await parseFoodText(transcript);
    };

    _mediaRecorder.start();
    state.isRecording = true;
    syncAddButtonLabel();
    setComposerExpanded("composer-row", true);
    btn.classList.add("voice-recording");
    label.classList.remove("hidden");
    label.textContent = "0:00";
    startEqVisualizer(stream);
    _recTimer = setInterval(() => {
      _recSeconds += 1;
      const m = Math.floor(_recSeconds / 60);
      const s = String(_recSeconds % 60).padStart(2, "0");
      label.textContent = `${m}:${s}`;
      if (_recSeconds >= 45 && _mediaRecorder && _mediaRecorder.state === "recording") {
        _mediaRecorder.stop();
      }
    }, 1000);
  } catch (err) {
    showToast("Microphone permission denied", true);
  }
}

// ---------- AI Add / Parse ----------
async function handleParseFood() {
  if (_mediaRecorder && _mediaRecorder.state === "recording") {
    _mediaRecorder.stop();
    return;
  }
  const input = document.getElementById("chat-input");
  const text = input.value.trim();
  if (!text && !state.pendingPhoto) {
    input.placeholder = "Type or tap the mic…";
    input.classList.remove("input-shake");
    void input.offsetWidth; // restart animation
    input.classList.add("input-shake");
    input.focus();
    setTimeout(() => input.classList.remove("input-shake"), 450);
    return;
  }
  await parseFoodText(text);
}

function renderParsedDraft() {
  const draft = state.parsedDraft;
  const wrap = document.getElementById("parsed-preview");
  syncAddButtonLabel();
  if (!draft) {
    wrap.classList.add("hidden");
    return;
  }
  wrap.classList.remove("hidden", "preview-fade-in");
  void wrap.offsetWidth;
  wrap.classList.add("preview-fade-in");

  const list = document.getElementById("parsed-items-list");
  // Group items belonging to the same "Meal: <Name>" into 1 clean collapsible preview card
  const grouped = [];
  draft.items.forEach((item, idx) => {
    const isMeal = item.notes && item.notes.startsWith("Meal: ");
    const mealName = isMeal ? item.notes.slice(6).trim() : null;
    const prev = grouped[grouped.length - 1];
    if (isMeal && prev && prev.type === "meal" && prev.mealName === mealName) {
      prev.entries.push({ item, idx });
    } else if (isMeal) {
      grouped.push({ type: "meal", mealName, entries: [{ item, idx }] });
    } else {
      grouped.push({ type: "single", item, idx });
    }
  });

  list.innerHTML = grouped
    .map((g) => {
      if (g.type === "meal") {
        const totK = Math.round(g.entries.reduce((s, e) => s + e.item.kcal, 0));
        const totP = Math.round(g.entries.reduce((s, e) => s + e.item.protein_g, 0));
        const idxsJson = JSON.stringify(g.entries.map((e) => e.idx));
        return `
          <div class="bg-[#f5f5f7] rounded-2xl p-3.5 space-y-2">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2 min-w-0">
                <span class="text-sm font-bold text-slate-900 truncate">${escapeHtml(g.mealName)}</span>
                <span class="px-2 py-0.5 text-[10px] rounded-full font-bold bg-indigo-100 text-indigo-700">Meal · ${g.entries.length}</span>
              </div>
              <div class="flex items-center gap-2.5 shrink-0">
                <span class="text-xs font-bold text-slate-800">${totK} kcal · <span class="text-indigo-600">${totP}g P</span></span>
                <button onclick='removeDraftIndices(${idxsJson})' class="text-slate-400 hover:text-rose-500 text-xs font-bold">✕</button>
              </div>
            </div>
            <details class="text-xs">
              <summary class="cursor-pointer text-slate-500 hover:text-slate-800 font-medium">Ingredients</summary>
              <div class="space-y-1.5 mt-2">
                ${g.entries
                  .map(
                    ({ item, idx }) => `
                  <div class="flex items-center justify-between gap-2 bg-white/80 rounded-xl px-2.5 py-1.5">
                    <span class="font-medium text-slate-800 truncate">${escapeHtml(item.food_name)}</span>
                    <div class="flex items-center gap-1.5 shrink-0">
                      <input type="number" step="1" min="1" value="${item.grams}"
                        oninput="updateDraftGrams(${idx}, this.value)"
                        class="input-clean !py-0.5 !px-2 w-16 text-xs font-semibold !bg-white" />
                      <span class="text-slate-400">g</span>
                      <button onclick="removeDraftItem(${idx})" class="text-slate-400 hover:text-rose-500 font-bold ml-0.5">✕</button>
                    </div>
                  </div>`
                  )
                  .join("")}
              </div>
            </details>
          </div>`;
      }

      const { item, idx } = g;
      const pw = getPieceWeight(item.food_id);
      const pieceCount = pw ? Math.round((item.grams / pw) * 10) / 10 : null;
      return `
      <div class="bg-[#f5f5f7] rounded-2xl p-3.5 space-y-2">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <span class="text-sm font-bold text-slate-900 truncate">${escapeHtml(item.food_name)}</span>
            <span class="px-2 py-0.5 text-[10px] rounded-full font-bold ${
              item.source === "ai_matched"
                ? "bg-emerald-100 text-emerald-700"
                : "bg-amber-100 text-amber-700"
            }">${item.source === "ai_matched" ? "Library" : "AI"}</span>
          </div>
          <button onclick="removeDraftItem(${idx})" class="text-slate-400 hover:text-rose-500 text-xs font-bold">✕</button>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="flex items-center gap-2">
            ${
              pw
                ? `<div class="inline-flex items-center gap-1 bg-white rounded-full px-1.5 py-0.5 border border-slate-200/80">
                    <button type="button" onclick="stepDraftPieces(${idx}, -1, ${pw})" class="w-6 h-6 rounded-full hover:bg-slate-100 font-bold text-slate-600">−</button>
                    <span id="draft-count-${idx}" class="font-bold text-slate-900 px-1">${pieceCount}×</span>
                    <button type="button" onclick="stepDraftPieces(${idx}, 1, ${pw})" class="w-6 h-6 rounded-full hover:bg-slate-100 font-bold text-slate-600">+</button>
                  </div>
                  <span id="draft-grams-lbl-${idx}" class="text-slate-400">(${Math.round(item.grams)}g)</span>`
                : `<input type="number" step="1" min="1" value="${item.grams}"
                    oninput="updateDraftGrams(${idx}, this.value)"
                    class="input-clean !py-1 !px-2.5 w-20 text-xs font-semibold !bg-white" />
                  <span class="text-slate-400 font-medium">g</span>`
            }
            <span id="draft-macros-${idx}" class="text-slate-700 font-semibold ml-1">
              ${Math.round(item.kcal)} kcal · <span class="text-indigo-600">${Math.round(item.protein_g)}g P</span>
            </span>
          </div>
          ${
            item.source === "ai_estimate"
              ? `<label class="flex items-center gap-1 text-slate-600 font-medium">
                  <input type="checkbox" ${item._saveToLib ? "checked" : ""} onchange="toggleSaveToLib(${idx}, this.checked)" class="accent-[#ff6b4a]" />
                  Save to library
                </label>`
              : ""
          }
        </div>
      </div>`;
    })
    .join("");

  const waterRow = document.getElementById("parsed-water-row");
  if (draft.water_ml > 0) {
    waterRow.classList.remove("hidden");
    document.getElementById("parsed-water-val").textContent = draft.water_ml;
    document.getElementById("parsed-water-check").checked = true;
  } else {
    waterRow.classList.add("hidden");
  }

  const weightRow = document.getElementById("parsed-weight-row");
  if (draft.weight_kg != null && draft.weight_kg > 0) {
    weightRow.classList.remove("hidden");
    document.getElementById("parsed-weight-val").textContent = draft.weight_kg.toFixed(2);
    document.getElementById("parsed-weight-check").checked = true;
  } else {
    weightRow.classList.add("hidden");
  }
}

window.stepDraftPieces = function (idx, delta, pieceWeight) {
  if (!state.parsedDraft || !state.parsedDraft.items[idx]) return;
  const item = state.parsedDraft.items[idx];
  const curCount = Math.round((item.grams / pieceWeight) * 10) / 10;
  const nextCount = Math.max(0.5, Math.round((curCount + delta) * 10) / 10);
  const nextGrams = Math.round(nextCount * pieceWeight * 10) / 10;
  updateDraftGrams(idx, nextGrams);
  const cEl = document.getElementById(`draft-count-${idx}`);
  if (cEl) cEl.textContent = `${nextCount}×`;
  const gEl = document.getElementById(`draft-grams-lbl-${idx}`);
  if (gEl) gEl.textContent = `(${Math.round(nextGrams)}g)`;
};

window.updateDraftGrams = function (idx, val) {
  const g = parseFloat(val);
  if (isNaN(g) || g <= 0 || !state.parsedDraft) return;
  const item = state.parsedDraft.items[idx];
  item.grams = g;
  const f = g / 100.0;
  item.kcal = Math.round(item.kcal_per_100g * f * 10) / 10;
  item.protein_g = Math.round(item.protein_per_100g * f * 10) / 10;
  item.carbs_g = Math.round(item.carbs_per_100g * f * 10) / 10;
  item.fat_g = Math.round(item.fat_per_100g * f * 10) / 10;
  item.fiber_g = Math.round(item.fiber_per_100g * f * 10) / 10;
  item.sugar_g = Math.round(item.sugar_per_100g * f * 10) / 10;
  item.sodium_mg = Math.round(item.sodium_mg_per_100g * f * 10) / 10;
  const el = document.getElementById(`draft-macros-${idx}`);
  if (el) el.innerHTML = `${Math.round(item.kcal)} kcal · <span class="text-indigo-600">${Math.round(item.protein_g)}g P</span>`;
};

window.toggleSaveToLib = function (idx, checked) {
  if (state.parsedDraft) state.parsedDraft.items[idx]._saveToLib = checked;
};

window.removeDraftItem = function (idx) {
  if (!state.parsedDraft) return;
  state.parsedDraft.items.splice(idx, 1);
  renderParsedDraft();
};

window.removeDraftIndices = function (indices) {
  if (!state.parsedDraft) return;
  const set = new Set(indices);
  state.parsedDraft.items = state.parsedDraft.items.filter((_, i) => !set.has(i));
  renderParsedDraft();
};

function collapseEl(id) {
  const wrap = document.getElementById(id);
  if (!wrap || wrap.classList.contains("hidden")) return;
  wrap.style.maxHeight = `${wrap.scrollHeight}px`;
  void wrap.offsetHeight;
  wrap.classList.add("preview-collapsing");
  setTimeout(() => {
    wrap.classList.add("hidden");
    wrap.classList.remove("preview-collapsing");
    wrap.style.maxHeight = "";
  }, 440);
}

function collapseParsedPreview() {
  collapseEl("parsed-preview");
}

async function confirmParsedItems() {
  const draft = state.parsedDraft;
  if (!draft) return;

  const includeWater = draft.water_ml > 0 && document.getElementById("parsed-water-check").checked;
  const includeWeight = draft.weight_kg != null && draft.weight_kg > 0 && document.getElementById("parsed-weight-check").checked;
  const mySeq = ++state.dayMutationSeq;

  // Step 1: Smoothly collapse preview card (440ms)
  state.parsedDraft = null;
  state.isAnalyzing = false;
  clearPendingPhoto(false);
  syncAddButtonLabel();
  const chatEl = document.getElementById("chat-input");
  chatEl.value = "";
  resetTextareaHeight(chatEl);
  setComposerExpanded("composer-row", false);
  syncChatClearBtn();
  collapseParsedPreview();

  // Step 2: Stagger list bounce-up + ring count-up by 220ms so your eye clearly sees the transition
  setTimeout(() => {
    if (state.dayData) {
      const tempBase = -Date.now();
      const optimisticLogs = draft.items.map((it, idx) => {
        const tid = tempBase - idx;
        state.recentAddedIds.add(tid);
        return {
          id: tid,
          log_date: state.date,
          meal_type: "snack",
          food_id: it.food_id,
          food_name: it.food_name,
          grams: it.grams,
          kcal: it.kcal,
          protein_g: it.protein_g,
          carbs_g: it.carbs_g,
          fat_g: it.fat_g,
          fiber_g: it.fiber_g,
          sugar_g: it.sugar_g,
          sodium_mg: it.sodium_mg,
          source: it.source,
          notes: it.notes || "",
        };
      });
      if (optimisticLogs.length) {
        state.dayData.logs = [...optimisticLogs, ...state.dayData.logs];
        recomputeDayTotals(state.dayData);
      }
      if (includeWater) state.dayData.water_ml += draft.water_ml;
      if (includeWeight) state.dayData.weight_kg = draft.weight_kg;
      renderDay(state.dayData);
      const addedK = Math.round(draft.items.reduce((s, x) => s + x.kcal, 0));
      const addedP = Math.round(draft.items.reduce((s, x) => s + x.protein_g, 0));
      if (draft.items.length) showToast(`✓ Added · +${addedK} kcal · ${addedP}g P`);
      else if (includeWeight) showToast(`✓ Weight ${draft.weight_kg.toFixed(2)} kg`);
      else if (includeWater) showToast(`✓ +${draft.water_ml} ml water`);
    }
  }, 220);

  try {
    for (const item of draft.items) {
      if (item._saveToLib && !item.food_id) {
        const created = await api("/api/foods", {
          method: "POST",
          body: JSON.stringify({
            name: item.food_name,
            brand: "",
            aliases: "",
            default_serving_g: item.grams,
            default_serving_label: `${item.grams} g`,
            kcal_per_100g: item.kcal_per_100g,
            protein_per_100g: item.protein_per_100g,
            carbs_per_100g: item.carbs_per_100g,
            fat_per_100g: item.fat_per_100g,
            fiber_per_100g: item.fiber_per_100g,
            sugar_per_100g: item.sugar_per_100g,
            sodium_mg_per_100g: item.sodium_mg_per_100g,
            is_favorite: false,
          }),
        });
        item.food_id = created.id;
        item.source = "ai_matched";
      }
    }

    const tasks = [];
    if (draft.items.length > 0) {
      tasks.push(
        api("/api/logs/batch", {
          method: "POST",
          body: JSON.stringify({
            items: draft.items.map((it) => ({
              log_date: state.date,
              meal_type: "snack",
              food_id: it.food_id,
              food_name: it.food_name,
              grams: it.grams,
              kcal: it.kcal,
              protein_g: it.protein_g,
              carbs_g: it.carbs_g,
              fat_g: it.fat_g,
              fiber_g: it.fiber_g,
              sugar_g: it.sugar_g,
              sodium_mg: it.sodium_mg,
              source: it.source,
              notes: it.notes || "",
            })),
          }),
        })
      );
    }
    if (includeWater) {
      tasks.push(api("/api/water", { method: "POST", body: JSON.stringify({ log_date: state.date, amount_ml: draft.water_ml }) }));
    }
    if (includeWeight) {
      tasks.push(api("/api/weights", { method: "POST", body: JSON.stringify({ log_date: state.date, weight_kg: draft.weight_kg }) }));
    }
    await Promise.all(tasks);
    // Quietly sync real DB IDs in background (only if no newer optimistic mutation started)
    if (state.dayMutationSeq === mySeq) loadDay();
    if (draft.items.some((i) => i._saveToLib)) loadFoods();
  } catch (err) {
    await loadDay();
    showToast(err.message, true);
  }
}

// ---------- Quick Empty Entry (Calories & Protein) ----------
window.openEmptyEntryModal = function () {
  document.getElementById("empty-entry-form").reset();
  document.getElementById("empty-entry-modal").classList.remove("hidden");
  setTimeout(() => document.getElementById("empty-kcal").focus(), 40);
};

window.closeEmptyEntryModal = function () {
  document.getElementById("empty-entry-modal").classList.add("hidden");
};

async function submitEmptyEntry(e) {
  e.preventDefault();
  const kcal = parseFloat(document.getElementById("empty-kcal").value) || 0;
  const protein_g = parseFloat(document.getElementById("empty-protein").value) || 0;
  const label = document.getElementById("empty-label").value.trim() || "Quick entry";
  closeEmptyEntryModal();
  const mySeq = ++state.dayMutationSeq;

  // 0ms Optimistic UI
  if (state.dayData) {
    const tid = -Date.now();
    state.recentAddedIds.add(tid);
    state.dayData.logs = [
      {
        id: tid,
        log_date: state.date,
        meal_type: "snack",
        food_id: null,
        food_name: label,
        grams: 0,
        kcal,
        protein_g,
        carbs_g: 0,
        fat_g: 0,
        fiber_g: 0,
        sugar_g: 0,
        sodium_mg: 0,
        source: "quick_entry",
        notes: "",
      },
      ...state.dayData.logs,
    ];
    recomputeDayTotals(state.dayData);
    renderDay(state.dayData);
    showToast(`✓ ${label} · +${Math.round(kcal)} kcal · ${Math.round(protein_g)}g P`);
  }

  try {
    await api("/api/logs", {
      method: "POST",
      body: JSON.stringify({
        log_date: state.date,
        meal_type: "snack",
        food_id: null,
        food_name: label,
        grams: 0,
        kcal,
        protein_g,
        carbs_g: 0,
        fat_g: 0,
        source: "quick_entry",
      }),
    });
    if (state.dayMutationSeq === mySeq) loadDay();
  } catch (err) {
    await loadDay();
    showToast(err.message, true);
  }
}

// ---------- Log From Library Modal ----------
function renderQuickLogOptions(query = "", preferredFoodId = null) {
  const select = document.getElementById("quick-log-food-select");
  const q = (query || "").trim().toLowerCase();
  const sorted = sortFoodsAlpha(state.foods);
  const filtered = q
    ? sorted.filter((f) => `${f.name} ${f.brand || ""} ${f.aliases || ""}`.toLowerCase().includes(q))
    : sorted;

  if (!filtered.length) {
    select.innerHTML = `<option value="">No matching foods</option>`;
    updateQuickLogPreview();
    return;
  }

  select.innerHTML = filtered
    .map((f) => `<option value="${f.id}">${escapeHtml(f.name)}</option>`)
    .join("");

  if (preferredFoodId && filtered.some((f) => f.id === Number(preferredFoodId))) {
    select.value = String(preferredFoodId);
  }
  const chosen = state.foods.find((f) => f.id === Number(select.value));
  document.getElementById("quick-log-grams").value = chosen ? chosen.default_serving_g : 100;
  updateQuickLogPreview();
}

window.openQuickLogModal = function (foodId = null) {
  const searchEl = document.getElementById("quick-log-search");
  if (searchEl) searchEl.value = "";
  renderQuickLogOptions("", foodId);
  document.getElementById("quick-log-modal").classList.remove("hidden");
  setTimeout(() => {
    if (foodId) {
      const g = document.getElementById("quick-log-grams");
      if (g) { g.focus(); g.select(); }
    } else if (searchEl) {
      searchEl.focus();
    }
  }, 40);
};

window.closeQuickLogModal = function () {
  document.getElementById("quick-log-modal").classList.add("hidden");
};

function updateQuickLogPreview() {
  const fid = Number(document.getElementById("quick-log-food-select").value);
  const grams = parseFloat(document.getElementById("quick-log-grams").value) || 0;
  const food = state.foods.find((f) => f.id === fid);
  const box = document.getElementById("quick-log-preview");
  if (!food) {
    box.textContent = "Add a food first.";
    return;
  }
  const fac = grams / 100.0;
  box.innerHTML = `<strong class="text-base text-slate-900">${Math.round(food.kcal_per_100g * fac)} kcal</strong> <span class="text-slate-400 mx-1">·</span> <strong class="text-base text-indigo-600">${(food.protein_per_100g * fac).toFixed(1)} g protein</strong>`;
}

async function submitQuickLog(e) {
  e.preventDefault();
  const fid = Number(document.getElementById("quick-log-food-select").value);
  const grams = parseFloat(document.getElementById("quick-log-grams").value);
  closeQuickLogModal();
  const mySeq = ++state.dayMutationSeq;

  // 0ms Optimistic UI
  const food = state.foods.find((f) => f.id === fid);
  if (state.dayData && food) {
    const fac = grams / 100.0;
    const tid = -Date.now();
    state.recentAddedIds.add(tid);
    state.dayData.logs = [
      {
        id: tid,
        log_date: state.date,
        meal_type: "snack",
        food_id: food.id,
        food_name: food.name,
        grams: Math.round(grams * 10) / 10,
        kcal: Math.round(food.kcal_per_100g * fac * 10) / 10,
        protein_g: Math.round(food.protein_per_100g * fac * 10) / 10,
        carbs_g: Math.round(food.carbs_per_100g * fac * 10) / 10,
        fat_g: Math.round(food.fat_per_100g * fac * 10) / 10,
        fiber_g: Math.round(food.fiber_per_100g * fac * 10) / 10,
        sugar_g: Math.round(food.sugar_per_100g * fac * 10) / 10,
        sodium_mg: Math.round(food.sodium_mg_per_100g * fac * 10) / 10,
        source: "library",
        notes: "",
      },
      ...state.dayData.logs,
    ];
    recomputeDayTotals(state.dayData);
    renderDay(state.dayData);
    showToast(`✓ ${food.name} · +${Math.round(food.kcal_per_100g * fac)} kcal · ${Math.round(food.protein_per_100g * fac)}g P`);
  }

  try {
    await api("/api/logs", {
      method: "POST",
      body: JSON.stringify({ log_date: state.date, meal_type: "snack", food_id: fid, grams }),
    });
    if (state.dayMutationSeq === mySeq) loadDay();
  } catch (err) {
    await loadDay();
    showToast(err.message, true);
  }
}

// ---------- Unified AI Add Food / Meal (streamlined with Today) ----------
let _libMediaRecorder = null;
let _libAudioChunks = [];
let _libRecTimer = null;
let _libRecSeconds = 0;
let _libParseAbortCtrl = null;
let _libParseSeq = 0;

function abortActiveLibraryParse() {
  if (_libParseAbortCtrl) {
    _libParseAbortCtrl.abort();
    _libParseAbortCtrl = null;
  }
}

function syncLibraryAddLabel() {
  const txt = document.getElementById("library-parse-btn-text");
  if (!txt) return;
  if (state.isLibraryRecording) txt.textContent = "Done";
  else if (state.libraryDraft || state.isLibraryAnalyzing) txt.textContent = "Update";
  else txt.textContent = "Add";
}

function setLibraryComposerState(mode, statusText = "Transcribing") {
  const frame = document.getElementById("lib-field-frame");
  const input = document.getElementById("library-chat-input");
  const overlay = document.getElementById("lib-status-overlay");
  const label = document.getElementById("lib-status-label");
  const placeholder = document.getElementById("lib-parsed-placeholder");

  if (mode === "transcribing") {
    if (frame) {
      frame.classList.add("is-busy");
      frame.classList.remove("is-analyzing");
    }
    if (input) input.classList.add("field-whoosh");
    if (label && statusText) label.textContent = statusText;
    if (overlay) overlay.classList.remove("hidden");
    if (placeholder) placeholder.classList.remove("is-open");
    startFluidCanvas("lib-fluid-canvas");
  } else if (mode === "analyzing") {
    stopFluidCanvas();
    if (frame) {
      frame.classList.remove("is-busy");
      frame.classList.add("is-analyzing");
    }
    if (input) input.classList.remove("field-whoosh");
    if (overlay) overlay.classList.add("hidden");
    if (placeholder) placeholder.classList.add("is-open");
  } else {
    stopFluidCanvas();
    if (frame) frame.classList.remove("is-busy", "is-analyzing");
    if (input) input.classList.remove("field-whoosh");
    if (overlay) overlay.classList.add("hidden");
    if (placeholder) placeholder.classList.remove("is-open");
  }
}

async function parseLibraryText(text) {
  abortActiveLibraryParse();
  const seq = ++_libParseSeq;
  const ctrl = new AbortController();
  _libParseAbortCtrl = ctrl;

  const btn = document.getElementById("library-parse-btn");
  state.isLibraryAnalyzing = true;
  btn.disabled = false;
  syncLibraryAddLabel();
  document.getElementById("library-parsed-preview").classList.add("hidden");
  setLibraryComposerState("analyzing");

  try {
    const body = { text };
    if (state.pendingLibraryPhoto) {
      body.image_base64 = state.pendingLibraryPhoto.dataUrl;
      body.image_mime_type = state.pendingLibraryPhoto.mimeType;
    }
    const res = await api("/api/library/parse", {
      method: "POST",
      signal: ctrl.signal,
      body: JSON.stringify(body),
    });
    if (seq !== _libParseSeq) return;
    state.libraryDraft = res;
    renderLibraryDraft();
  } catch (err) {
    if (err && err.name === "AbortError") return;
    if (seq === _libParseSeq) showToast(err.message, true);
  } finally {
    if (seq === _libParseSeq) {
      _libParseAbortCtrl = null;
      state.isLibraryAnalyzing = false;
      btn.disabled = false;
      syncLibraryAddLabel();
      setLibraryComposerState("idle");
    }
  }
}

async function toggleLibraryVoice() {
  clearTimeout(_libBlurTimer);
  const btn = document.getElementById("lib-voice-btn");
  const parseBtn = document.getElementById("library-parse-btn");
  const label = document.getElementById("lib-voice-label");
  const chatInput = document.getElementById("library-chat-input");

  if (_libMediaRecorder && _libMediaRecorder.state === "recording") {
    _libMediaRecorder.stop();
    return;
  }

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return showToast("Voice recording not supported in this browser", true);
  }

  try {
    abortActiveLibraryParse();
    const stream = await getSpeechStream();
    const { recorder, mimeType } = createSpeechRecorder(stream);
    _libMediaRecorder = recorder;
    _libAudioChunks = [];
    _libRecSeconds = 0;

    _libMediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) _libAudioChunks.push(e.data);
    };

    _libMediaRecorder.onstop = async () => {
      clearInterval(_libRecTimer);
      stream.getTracks().forEach((t) => t.stop());
      state.isLibraryRecording = false;
      btn.classList.remove("voice-recording");
      label.textContent = "";
      label.classList.add("hidden");
      btn.disabled = true;
      parseBtn.disabled = true;
      state.isLibraryTranscribing = true;
      syncLibraryAddLabel();
      document.getElementById("library-parsed-preview").classList.add("hidden");
      setLibraryComposerState("transcribing", "Transcribing");

      let transcript = "";
      try {
        const finalMime = _libMediaRecorder.mimeType || mimeType || "audio/mp4";
        const blob = new Blob(_libAudioChunks, { type: finalMime });
        if (blob.size < 200) {
          showToast("Recording too short", true);
          return;
        }
        const b64 = await blobToDataUrl(blob);
        const tRes = await api("/api/transcribe-audio", {
          method: "POST",
          body: JSON.stringify({ audio_base64: b64, mime_type: finalMime }),
        });
        transcript = ((tRes && (tRes.text || tRes.transcript)) || "").trim();
        if (!transcript) {
          showToast("Didn't catch anything — try again", true);
          return;
        }
        revealTranscriptInInput(chatInput, transcript);
      } catch (err) {
        showToast(err.message, true);
        return;
      } finally {
        btn.disabled = false;
        state.isLibraryTranscribing = false;
        if (!transcript) {
          parseBtn.disabled = false;
          setLibraryComposerState("idle");
          if (!chatInput.value.trim() && document.activeElement !== chatInput) {
            setComposerExpanded("lib-composer-row", false);
            resetTextareaHeight(chatInput);
          }
        }
      }

      await parseLibraryText(transcript);
    };

    _libMediaRecorder.start();
    state.isLibraryRecording = true;
    syncLibraryAddLabel();
    setComposerExpanded("lib-composer-row", true);
    btn.classList.add("voice-recording");
    label.classList.remove("hidden");
    label.textContent = "0:00";
    _libRecTimer = setInterval(() => {
      _libRecSeconds += 1;
      const m = Math.floor(_libRecSeconds / 60);
      const s = String(_libRecSeconds % 60).padStart(2, "0");
      label.textContent = `${m}:${s}`;
      if (_libRecSeconds >= 45 && _libMediaRecorder && _libMediaRecorder.state === "recording") {
        _libMediaRecorder.stop();
      }
    }, 1000);
  } catch (err) {
    showToast("Microphone permission denied", true);
  }
}

async function handleLibraryParse() {
  if (_libMediaRecorder && _libMediaRecorder.state === "recording") {
    _libMediaRecorder.stop();
    return;
  }
  const input = document.getElementById("library-chat-input");
  const text = input.value.trim();
  if (!text && !state.pendingLibraryPhoto) {
    input.placeholder = "Type or tap the mic…";
    input.classList.remove("input-shake");
    void input.offsetWidth;
    input.classList.add("input-shake");
    input.focus();
    setTimeout(() => input.classList.remove("input-shake"), 450);
    return;
  }
  await parseLibraryText(text);
}

function renderLibraryDraft() {
  const draft = state.libraryDraft;
  const wrap = document.getElementById("library-parsed-preview");
  const body = document.getElementById("library-parsed-body");
  syncLibraryAddLabel();
  if (!draft) {
    wrap.classList.add("hidden");
    return;
  }
  wrap.classList.remove("hidden", "preview-fade-in");
  void wrap.offsetWidth;
  wrap.classList.add("preview-fade-in");

  if (draft.kind === "meal") {
    const totKcal = Math.round((draft.meal_items || []).reduce((s, x) => s + x.kcal, 0));
    const totProt = Math.round((draft.meal_items || []).reduce((s, x) => s + x.protein_g, 0));
    const newCount = (draft.meal_items || []).filter((x) => x.is_new).length;
    body.innerHTML = `
      <div class="bg-[#f5f5f7] rounded-2xl p-3.5 space-y-2.5 text-xs">
        <div class="flex items-center justify-between gap-2">
          <span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-100 text-indigo-700">New Meal</span>
          <span id="lib-draft-meal-totals" class="font-bold text-slate-700">${totKcal} kcal · <span class="text-indigo-600">${totProt}g P</span></span>
        </div>
        <input id="lib-draft-meal-name" value="${escapeHtml(draft.meal_name || "")}" class="input-clean w-full !bg-white font-semibold text-sm" />
        <div class="space-y-1.5">
          ${(draft.meal_items || [])
            .map(
              (it, idx) => `
            <div class="flex items-center justify-between gap-2 bg-white rounded-xl px-3 py-2">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="font-semibold text-slate-800 truncate">${escapeHtml(it.food_name)}</span>
                ${
                  it.is_new
                    ? `<span class="px-1.5 py-0.5 rounded-full text-[9px] font-bold bg-amber-100 text-amber-700 shrink-0">New · AI</span>`
                    : ""
                }
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <input type="number" step="1" min="1" value="${it.grams}"
                  oninput="updateLibMealGrams(${idx}, this.value)"
                  class="input-clean !py-0.5 !px-2 w-16 text-xs font-semibold" />
                <span class="text-slate-400">g</span>
                <button type="button" onclick="removeLibMealItem(${idx})" class="text-slate-400 hover:text-rose-500 font-bold ml-1">✕</button>
              </div>
            </div>`
            )
            .join("")}
        </div>
        ${
          newCount > 0
            ? `<div class="text-[11px] text-amber-700 px-1">${newCount} new food${newCount > 1 ? "s" : ""} will also be added to your library on Save.</div>`
            : ""
        }
      </div>`;
    return;
  }

  const f = draft.food;
  const catOptions = [
    `<option value="">Auto (smart)</option>`,
    ...FOOD_CATEGORIES.map(
      (c) => `<option value="${c.key}" ${(f.category || "") === c.key ? "selected" : ""}>${escapeHtml(c.label)}</option>`
    ),
  ].join("");
  body.innerHTML = `
    <div class="bg-[#f5f5f7] rounded-2xl p-3.5 space-y-2.5 text-xs">
      <div class="flex items-center justify-between">
        <span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-700">New Food · per 100 g</span>
      </div>
      <div class="grid grid-cols-2 gap-2.5">
        <label class="col-span-2 space-y-1">
          <span class="text-slate-500 font-medium">Name</span>
          <input id="lib-draft-name" value="${escapeHtml(f.name)}" class="input-clean w-full !bg-white font-semibold" />
        </label>
        <label class="space-y-1">
          <span class="text-slate-500 font-medium">Brand</span>
          <input id="lib-draft-brand" value="${escapeHtml(f.brand || "")}" placeholder="e.g. Spar, Hofer" class="input-clean w-full !bg-white" />
        </label>
        <label class="space-y-1">
          <span class="text-slate-500 font-medium">Default serving (g)</span>
          <input id="lib-draft-serving" type="number" step="1" value="${f.default_serving_g}" class="input-clean w-full !bg-white" />
        </label>
        <label class="space-y-1">
          <span class="text-[#ff6b4a] font-bold">Calories (kcal / 100g)</span>
          <input id="lib-draft-kcal" type="number" step="0.1" value="${f.kcal_per_100g}" class="input-clean w-full !bg-white font-semibold" />
        </label>
        <label class="space-y-1">
          <span class="text-indigo-500 font-bold">Protein (g / 100g)</span>
          <input id="lib-draft-protein" type="number" step="0.1" value="${f.protein_per_100g}" class="input-clean w-full !bg-white font-semibold" />
        </label>
        <label class="space-y-1">
          <span class="text-slate-500 font-medium">Carbs (g / 100g)</span>
          <input id="lib-draft-carbs" type="number" step="0.1" value="${f.carbs_per_100g}" class="input-clean w-full !bg-white" />
        </label>
        <label class="space-y-1">
          <span class="text-slate-500 font-medium">Fat (g / 100g)</span>
          <input id="lib-draft-fat" type="number" step="0.1" value="${f.fat_per_100g}" class="input-clean w-full !bg-white" />
        </label>
        <details class="col-span-2 pt-0.5">
          <summary class="cursor-pointer text-slate-400 hover:text-slate-700 font-semibold">More details (category, aliases, fiber, sugar, sodium)</summary>
          <div class="grid grid-cols-2 gap-2.5 mt-2">
            <label class="col-span-2 space-y-1">
              <span class="text-slate-500 font-medium">Category</span>
              <select id="lib-draft-category" class="input-clean w-full !bg-white">${catOptions}</select>
            </label>
            <label class="col-span-2 space-y-1">
              <span class="text-slate-500 font-medium">Aliases</span>
              <input id="lib-draft-aliases" value="${escapeHtml(f.aliases || "")}" placeholder="Optional voice aliases" class="input-clean w-full !bg-white" />
            </label>
            <label class="space-y-1">
              <span class="text-slate-500 font-medium">Fiber (g)</span>
              <input id="lib-draft-fiber" type="number" step="0.1" value="${f.fiber_per_100g || 0}" class="input-clean w-full !bg-white" />
            </label>
            <label class="space-y-1">
              <span class="text-slate-500 font-medium">Sugar (g)</span>
              <input id="lib-draft-sugar" type="number" step="0.1" value="${f.sugar_per_100g || 0}" class="input-clean w-full !bg-white" />
            </label>
            <label class="col-span-2 space-y-1">
              <span class="text-slate-500 font-medium">Sodium (mg)</span>
              <input id="lib-draft-sodium" type="number" step="1" value="${f.sodium_mg_per_100g || 0}" class="input-clean w-full !bg-white" />
            </label>
          </div>
        </details>
      </div>
    </div>`;
}

window.updateLibMealGrams = function (idx, val) {
  const g = parseFloat(val);
  if (!isNaN(g) && g > 0 && state.libraryDraft && state.libraryDraft.meal_items[idx]) {
    const it = state.libraryDraft.meal_items[idx];
    it.grams = g;
    it.kcal = Math.round((it.kcal_per_100g * g) / 10) / 10;
    it.protein_g = Math.round((it.protein_per_100g * g) / 10) / 10;
    const totKcal = Math.round(state.libraryDraft.meal_items.reduce((s, x) => s + x.kcal, 0));
    const totProt = Math.round(state.libraryDraft.meal_items.reduce((s, x) => s + x.protein_g, 0));
    const el = document.getElementById("lib-draft-meal-totals");
    if (el) el.innerHTML = `${totKcal} kcal · <span class="text-indigo-600">${totProt}g P</span>`;
  }
};

window.removeLibMealItem = function (idx) {
  if (!state.libraryDraft) return;
  state.libraryDraft.meal_items.splice(idx, 1);
  renderLibraryDraft();
};

async function confirmLibraryDraft() {
  const draft = state.libraryDraft;
  if (!draft) return;
  try {
    if (draft.kind === "meal") {
      const name = document.getElementById("lib-draft-meal-name").value.trim();
      const rawItems = draft.meal_items || [];
      if (!name || !rawItems.length) return showToast("Meal needs a name and at least 1 ingredient", true);

      // Auto-create any missing AI-estimated foods first
      const resolvedItems = [];
      for (const it of rawItems) {
        let fid = it.food_id;
        if (!fid) {
          const created = await api("/api/foods", {
            method: "POST",
            body: JSON.stringify({
              name: it.food_name,
              brand: "",
              aliases: "",
              default_serving_g: it.grams,
              default_serving_label: `${it.grams} g`,
              kcal_per_100g: it.kcal_per_100g,
              protein_per_100g: it.protein_per_100g,
              carbs_per_100g: it.carbs_per_100g,
              fat_per_100g: it.fat_per_100g,
              fiber_per_100g: it.fiber_per_100g,
              sugar_per_100g: it.sugar_per_100g,
              sodium_mg_per_100g: it.sodium_mg_per_100g,
              is_favorite: false,
            }),
          });
          fid = created.id;
        }
        resolvedItems.push({ food_id: fid, grams: it.grams });
      }
      await api("/api/meals", { method: "POST", body: JSON.stringify({ name, items: resolvedItems }) });
      showToast("Meal saved");
    } else {
      const f = draft.food;
      const serving = parseFloat(document.getElementById("lib-draft-serving").value) || 100;
      await api("/api/foods", {
        method: "POST",
        body: JSON.stringify({
          ...f,
          name: document.getElementById("lib-draft-name").value.trim() || f.name,
          brand: document.getElementById("lib-draft-brand").value.trim(),
          category: document.getElementById("lib-draft-category").value || "",
          aliases: document.getElementById("lib-draft-aliases").value.trim(),
          kcal_per_100g: parseFloat(document.getElementById("lib-draft-kcal").value) || 0,
          protein_per_100g: parseFloat(document.getElementById("lib-draft-protein").value) || 0,
          carbs_per_100g: parseFloat(document.getElementById("lib-draft-carbs").value) || 0,
          fat_per_100g: parseFloat(document.getElementById("lib-draft-fat").value) || 0,
          fiber_per_100g: parseFloat(document.getElementById("lib-draft-fiber").value) || 0,
          sugar_per_100g: parseFloat(document.getElementById("lib-draft-sugar").value) || 0,
          sodium_mg_per_100g: parseFloat(document.getElementById("lib-draft-sodium").value) || 0,
          default_serving_g: serving,
          default_serving_label: `${serving} g`,
        }),
      });
      showToast("Food saved");
    }
    state.libraryDraft = null;
    state.isLibraryAnalyzing = false;
    clearPendingPhoto(true);
    syncLibraryAddLabel();
    const libEl = document.getElementById("library-chat-input");
    libEl.value = "";
    resetTextareaHeight(libEl);
    setComposerExpanded("lib-composer-row", false);
    syncLibraryClearBtn();
    collapseEl("library-parsed-preview");
    await Promise.all([loadFoods(document.getElementById("food-search").value), loadMeals(), loadDay()]);
  } catch (err) {
    showToast(err.message, true);
  }
}

// ---------- Personal Food Library ----------
async function loadFoods(q = "") {
  try {
    state.foods = await api(`/api/foods?q=${encodeURIComponent(q)}`);
    renderFoodsList();
  } catch (err) {
    showToast(err.message, true);
  }
}

function renderFoodRowHtml(f) {
  const expanded = state.expandedFoodId === f.id;
  const brandClean = (f.brand || "").trim();
  const showBrand =
    brandClean &&
    !/^(generic|generic de|fresh)$/i.test(brandClean) &&
    !f.name.toLowerCase().includes(brandClean.toLowerCase());
  return `
    <div data-row-key="food-${f.id}" class="swipe-item">
      <button type="button" class="swipe-delete-bg" onclick="event.stopPropagation(); deleteFood(${f.id}, true)">Delete</button>
      <div class="swipe-content log-row px-3.5 py-[7px] lg:px-4 lg:py-[6px]" onclick="toggleFoodExpand(${f.id}, this)">
        <div class="flex items-center justify-between gap-2">
          <div class="min-w-0 flex-1 lg:flex lg:items-center lg:justify-between lg:gap-3">
            <div class="text-[13.5px] lg:text-[13px] font-medium text-slate-900 leading-snug truncate">${escapeHtml(f.name)}${showBrand ? ` <span class="text-[11.5px] font-normal text-slate-400">· ${escapeHtml(brandClean)}</span>` : ""}</div>
            <div class="text-[11.5px] font-normal text-slate-400 leading-tight mt-px lg:mt-0 shrink-0 tabular-nums">${Math.round(f.kcal_per_100g)} kcal</div>
          </div>
          <button onclick="event.stopPropagation(); openQuickLogModal(${f.id})" class="pill-quick !py-1 !px-2.5 !text-[11px] shrink-0">+ Add</button>
        </div>
        ${
          expanded
            ? `<div class="mt-3 pt-2.5 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500" onclick="event.stopPropagation()">
                <div class="font-medium">${brandClean && !/^(generic|generic de|generic eu|fresh)$/i.test(brandClean) ? `<span class="text-slate-700 font-semibold">${escapeHtml(brandClean)}</span> · ` : ""}P ${f.protein_per_100g}g · C ${f.carbs_per_100g}g · F ${f.fat_per_100g}g · Default ${f.default_serving_g}g</div>
                <div class="grid grid-cols-2 gap-2.5 w-full mt-1">
                  <button onclick="openFoodModal(${f.id})" class="btn-soft row-action-btn w-full">Edit</button>
                  <button onclick="deleteFood(${f.id}, true)" class="btn-soft row-action-btn w-full !text-rose-600 hover:!bg-rose-50">Delete</button>
                </div>
              </div>`
            : ""
        }
      </div>
    </div>`;
}

function renderFoodCategoryPills() {
  const strip = document.getElementById("food-category-strip");
  if (!strip) return;
  const counts = {};
  state.foods.forEach((f) => {
    const c = f.category || "other";
    counts[c] = (counts[c] || 0) + 1;
  });
  const activeCats = FOOD_CATEGORIES.filter((c) => counts[c.key] > 0);
  if (activeCats.length <= 1) {
    strip.innerHTML = "";
    return;
  }
  const pills = [
    `<button type="button" onclick="selectFoodCategory('all')" class="cat-pill ${state.foodCategory === "all" ? "active" : ""}">All</button>`,
    ...activeCats.map(
      (c) =>
        `<button type="button" onclick="selectFoodCategory('${c.key}')" class="cat-pill ${state.foodCategory === c.key ? "active" : ""}">${escapeHtml(c.label)}</button>`
    ),
  ];
  strip.innerHTML = pills.join("");
}

window.selectFoodCategory = function (cat) {
  state.foodCategory = cat;
  renderFoodsList();
};

function sortFoodsAlpha(items) {
  return [...items].sort((a, b) => {
    const byName = (a.name || "").localeCompare(b.name || "", "de", { sensitivity: "base" });
    if (byName !== 0) return byName;
    return (a.brand || "").localeCompare(b.brand || "", "de", { sensitivity: "base" });
  });
}

function renderFoodsList() {
  const list = document.getElementById("foods-list");
  renderFoodCategoryPills();

  if (!state.foods.length) {
    list.innerHTML = `<div class="card p-6 text-center text-sm text-slate-400">No foods found</div>`;
    return;
  }

  const sortedFoods = sortFoodsAlpha(state.foods);
  const searchVal = (document.getElementById("food-search")?.value || "").trim();

  // When searching, show a flat instant-results card across all categories
  if (searchVal) {
    list.innerHTML = `<div class="card divide-y divide-slate-100 overflow-hidden">${sortedFoods.map(renderFoodRowHtml).join("")}</div>`;
    attachSwipeHandlers(list);
    return;
  }

  // If a specific category pill is selected, show just that category's card
  if (state.foodCategory !== "all") {
    const filtered = sortedFoods.filter((f) => (f.category || "other") === state.foodCategory);
    if (!filtered.length) {
      state.foodCategory = "all";
      renderFoodCategoryPills();
    } else {
      list.innerHTML = `<div class="card divide-y divide-slate-100 overflow-hidden">${filtered.map(renderFoodRowHtml).join("")}</div>`;
      attachSwipeHandlers(list);
      return;
    }
  }

  // "All" view: grouped cleanly by category, sorted A–Z within each group
  const buckets = new Map();
  FOOD_CATEGORIES.forEach((c) => buckets.set(c.key, []));
  sortedFoods.forEach((f) => {
    const key = buckets.has(f.category) ? f.category : "other";
    buckets.get(key).push(f);
  });

  const sections = [];
  for (const cat of FOOD_CATEGORIES) {
    const items = buckets.get(cat.key);
    if (!items || !items.length) continue;
    sections.push(`
      <div class="card overflow-hidden">
        <div class="cat-card-header px-4 py-2 flex items-center justify-between border-b border-slate-100">
          <span class="text-[11px] font-bold uppercase tracking-wider text-slate-400">${escapeHtml(cat.label)}</span>
          <span class="text-[11px] font-medium text-slate-400/80">${items.length} · per 100 g</span>
        </div>
        <div class="divide-y divide-slate-100">${items.map(renderFoodRowHtml).join("")}</div>
      </div>`);
  }
  list.innerHTML = sections.join("");
  attachSwipeHandlers(list);
}

window.toggleFoodExpand = function (id, el = null) {
  if ((el && el.dataset.swipeOpen === "1") || _openSwipeEl) {
    closeOpenSwipe();
    return;
  }
  state.expandedFoodId = state.expandedFoodId === id ? null : id;
  renderFoodsList();
};

window.openFoodModal = function (foodId = null) {
  const form = document.getElementById("food-form");
  form.reset();
  document.getElementById("salt-converter").value = "";
  document.getElementById("autofill-query").value = "";

  if (foodId) {
    const f = state.foods.find((x) => x.id === foodId);
    if (!f) return;
    document.getElementById("food-modal-title").textContent = "Edit Food";
    form.elements.id.value = f.id;
    form.elements.name.value = f.name;
    form.elements.brand.value = f.brand;
    form.elements.aliases.value = f.aliases;
    if (form.elements.category) form.elements.category.value = f.category || "";
    form.elements.default_serving_g.value = f.default_serving_g;
    form.elements.default_serving_label.value = f.default_serving_label;
    form.elements.kcal_per_100g.value = f.kcal_per_100g;
    form.elements.protein_per_100g.value = f.protein_per_100g;
    form.elements.carbs_per_100g.value = f.carbs_per_100g;
    form.elements.fat_per_100g.value = f.fat_per_100g;
    form.elements.fiber_per_100g.value = f.fiber_per_100g;
    form.elements.sugar_per_100g.value = f.sugar_per_100g;
    form.elements.sodium_mg_per_100g.value = f.sodium_mg_per_100g;
    form.elements.is_favorite.checked = f.is_favorite;
  } else {
    document.getElementById("food-modal-title").textContent = "Add Food";
    form.elements.id.value = "";
  }
  document.getElementById("food-modal").classList.remove("hidden");
};

window.closeFoodModal = function () {
  document.getElementById("food-modal").classList.add("hidden");
};

async function handleAutofillFood() {
  const q = document.getElementById("autofill-query").value.trim();
  if (!q) return;
  const btn = document.getElementById("autofill-btn");
  btn.disabled = true;
  btn.textContent = "…";
  try {
    const f = await api("/api/foods/autofill", { method: "POST", body: JSON.stringify({ query: q }) });
    const form = document.getElementById("food-form");
    form.elements.name.value = f.name;
    form.elements.brand.value = f.brand;
    form.elements.aliases.value = f.aliases;
    if (form.elements.category) form.elements.category.value = f.category || "";
    form.elements.default_serving_g.value = f.default_serving_g;
    form.elements.default_serving_label.value = f.default_serving_label;
    form.elements.kcal_per_100g.value = f.kcal_per_100g;
    form.elements.protein_per_100g.value = f.protein_per_100g;
    form.elements.carbs_per_100g.value = f.carbs_per_100g;
    form.elements.fat_per_100g.value = f.fat_per_100g;
    form.elements.fiber_per_100g.value = f.fiber_per_100g;
    form.elements.sugar_per_100g.value = f.sugar_per_100g;
    form.elements.sodium_mg_per_100g.value = f.sodium_mg_per_100g;
    showToast("Autofilled");
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "Autofill";
  }
}

async function submitFoodForm(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  const id = fd.get("id");
  const payload = {
    name: fd.get("name"),
    brand: fd.get("brand") || "",
    aliases: fd.get("aliases") || "",
    category: fd.get("category") || "",
    default_serving_g: parseFloat(fd.get("default_serving_g")) || 100,
    default_serving_label: fd.get("default_serving_label") || "100 g",
    kcal_per_100g: parseFloat(fd.get("kcal_per_100g")) || 0,
    protein_per_100g: parseFloat(fd.get("protein_per_100g")) || 0,
    carbs_per_100g: parseFloat(fd.get("carbs_per_100g")) || 0,
    fat_per_100g: parseFloat(fd.get("fat_per_100g")) || 0,
    fiber_per_100g: parseFloat(fd.get("fiber_per_100g")) || 0,
    sugar_per_100g: parseFloat(fd.get("sugar_per_100g")) || 0,
    sodium_mg_per_100g: parseFloat(fd.get("sodium_mg_per_100g")) || 0,
    is_favorite: e.target.elements.is_favorite.checked,
  };
  try {
    if (id) {
      await api(`/api/foods/${id}`, { method: "PUT", body: JSON.stringify(payload) });
    } else {
      await api("/api/foods", { method: "POST", body: JSON.stringify(payload) });
    }
    closeFoodModal();
    await Promise.all([loadFoods(document.getElementById("food-search").value), loadDay()]);
    showToast("Saved");
  } catch (err) {
    showToast(err.message, true);
  }
}

window.deleteFood = async function (id, skipConfirm = false) {
  if (!skipConfirm && !confirm("Delete this food?")) return;
  const prev = [...state.foods];
  animateRowExit(`food-${id}`, () => {
    state.foods = state.foods.filter((x) => x.id !== id);
    state.expandedFoodId = null;
    renderFoodsList();
  });
  try {
    await api(`/api/foods/${id}`, { method: "DELETE" });
    loadDay();
  } catch (err) {
    state.foods = prev;
    renderFoodsList();
    showToast(err.message, true);
  }
};

// ---------- Saved Meals ----------
async function loadMeals() {
  try {
    state.meals = await api("/api/meals");
    renderMealsList();
  } catch (err) {
    showToast(err.message, true);
  }
}

function renderMealsList() {
  const sec = document.getElementById("meals-section");
  const el = document.getElementById("meals-list");
  if (!state.meals.length) {
    sec.classList.add("hidden");
    return;
  }
  sec.classList.remove("hidden");
  el.innerHTML = state.meals
    .map((m) => {
      const expanded = state.expandedMealId === m.id;
      const summary = m.items.map((it) => `${it.grams}g ${escapeHtml(it.food_name)}`).join(" · ");
      return `
        <div data-row-key="meal-${m.id}" class="swipe-item">
          <button type="button" class="swipe-delete-bg" onclick="event.stopPropagation(); deleteMeal(${m.id}, true)">Delete</button>
          <div class="swipe-content log-row px-3.5 py-[7px] lg:px-4 lg:py-[6px]" onclick="toggleMealExpand(${m.id}, this)">
            <div class="flex items-center justify-between gap-2">
              <div class="min-w-0 flex-1 lg:flex lg:items-center lg:justify-between lg:gap-3">
                <div class="text-[13.5px] lg:text-[13px] font-medium text-slate-900 leading-snug truncate">${escapeHtml(m.name)}</div>
                <div class="text-[11.5px] font-normal text-slate-400 leading-tight mt-px lg:mt-0 shrink-0 tabular-nums">${Math.round(m.total_kcal)} kcal</div>
              </div>
              <button onclick="event.stopPropagation(); logMealTemplate(${m.id}, this)" class="pill-quick !py-1 !px-2.5 !text-[11px] shrink-0">+ Add</button>
            </div>
            ${
              expanded
                ? `<div class="mt-3 pt-2.5 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500" onclick="event.stopPropagation()">
                    <div class="font-medium"><span class="text-indigo-500 font-semibold">${Math.round(m.total_protein_g)}g P</span> · ${summary}</div>
                    <div class="grid grid-cols-2 gap-2.5 w-full mt-1">
                      <button onclick="openMealModal(${m.id})" class="btn-soft row-action-btn w-full">Edit</button>
                      <button onclick="deleteMeal(${m.id}, true)" class="btn-soft row-action-btn w-full !text-rose-600 hover:!bg-rose-50">Delete</button>
                    </div>
                  </div>`
                : ""
            }
          </div>
        </div>`;
    })
    .join("");
  attachSwipeHandlers(el);
}

window.toggleMealExpand = function (id, el = null) {
  if ((el && el.dataset.swipeOpen === "1") || _openSwipeEl) {
    closeOpenSwipe();
    return;
  }
  state.expandedMealId = state.expandedMealId === id ? null : id;
  renderMealsList();
};

window.logMealTemplate = async function (id, btnEl = null) {
  if (btnEl) {
    const orig = btnEl.textContent;
    btnEl.classList.add("pill-added");
    btnEl.textContent = "✓ Added";
    setTimeout(() => {
      btnEl.classList.remove("pill-added");
      btnEl.textContent = orig;
    }, 750);
  }

  // 0ms Optimistic UI
  const mySeq = ++state.dayMutationSeq;
  const tpl = state.meals.find((m) => m.id === id) || (state.dayData && (state.dayData.quick_meals || []).find((m) => m.id === id));
  if (state.dayData && tpl && tpl.items) {
    const tempBase = -Date.now();
    const newRows = tpl.items.map((it, idx) => {
      const tid = tempBase - idx;
      state.recentAddedIds.add(tid);
      return {
        id: tid,
        log_date: state.date,
        meal_type: "snack",
        food_id: it.food_id,
        food_name: it.food_name,
        grams: it.grams,
        kcal: it.kcal,
        protein_g: it.protein_g,
        carbs_g: it.carbs_g,
        fat_g: it.fat_g,
        fiber_g: 0,
        sugar_g: 0,
        sodium_mg: 0,
        source: "meal_template",
        notes: `Meal: ${tpl.name}`,
      };
    });
    state.dayData.logs = [...newRows, ...state.dayData.logs];
    recomputeDayTotals(state.dayData);
    renderDay(state.dayData);
    showToast(`✓ ${tpl.name} · +${Math.round(tpl.total_kcal)} kcal · ${Math.round(tpl.total_protein_g)}g P`);
  }

  try {
    await api(`/api/meals/${id}/log`, {
      method: "POST",
      body: JSON.stringify({ log_date: state.date, meal_type: "snack", multiplier: 1.0 }),
    });
    if (state.dayMutationSeq === mySeq) loadDay();
  } catch (err) {
    await loadDay();
    showToast(err.message, true);
  }
};

window.deleteMeal = async function (id, skipConfirm = false) {
  if (!skipConfirm && !confirm("Delete this meal?")) return;
  const prev = [...state.meals];
  animateRowExit(`meal-${id}`, () => {
    state.meals = state.meals.filter((x) => x.id !== id);
    state.expandedMealId = null;
    renderMealsList();
  });
  try {
    await api(`/api/meals/${id}`, { method: "DELETE" });
    loadDay();
  } catch (err) {
    state.meals = prev;
    renderMealsList();
    showToast(err.message, true);
  }
};

window.openMealModal = function (mealId = null) {
  document.getElementById("meal-rows").innerHTML = "";
  if (mealId) {
    const m = state.meals.find((x) => x.id === mealId);
    if (!m) return;
    document.getElementById("meal-modal-title").textContent = "Edit Meal";
    document.getElementById("meal-id").value = m.id;
    document.getElementById("meal-name").value = m.name;
    m.items.forEach((it) => addMealIngredientRow(it.food_id, it.grams));
  } else {
    document.getElementById("meal-modal-title").textContent = "New Meal";
    document.getElementById("meal-id").value = "";
    document.getElementById("meal-name").value = "";
    addMealIngredientRow();
    addMealIngredientRow();
  }
  document.getElementById("meal-modal").classList.remove("hidden");
};

window.closeMealModal = function () {
  document.getElementById("meal-modal").classList.add("hidden");
};

function addMealIngredientRow(selectedFoodId = null, grams = 100) {
  const row = document.createElement("div");
  row.className = "flex gap-2 items-center";
  const options = state.foods
    .map((f) => `<option value="${f.id}" ${f.id === selectedFoodId ? "selected" : ""}>${escapeHtml(f.name)}</option>`)
    .join("");
  row.innerHTML = `
    <select class="meal-food-sel input-clean flex-1 text-xs">${options}</select>
    <input type="number" step="1" min="1" value="${grams}" class="meal-food-g input-clean w-20 text-xs font-semibold" placeholder="g" />
    <button type="button" onclick="this.parentElement.remove()" class="text-slate-400 hover:text-rose-500 font-bold">✕</button>
  `;
  document.getElementById("meal-rows").appendChild(row);
}

async function submitMealForm(e) {
  e.preventDefault();
  const id = document.getElementById("meal-id").value;
  const name = document.getElementById("meal-name").value.trim();
  const rows = [...document.querySelectorAll("#meal-rows > div")];
  const items = rows
    .map((r) => ({
      food_id: Number(r.querySelector(".meal-food-sel").value),
      grams: parseFloat(r.querySelector(".meal-food-g").value),
    }))
    .filter((it) => it.food_id && it.grams > 0);
  if (!name || !items.length) return showToast("Add a name and ingredient", true);
  try {
    if (id) {
      await api(`/api/meals/${id}`, { method: "PUT", body: JSON.stringify({ name, items }) });
    } else {
      await api("/api/meals", { method: "POST", body: JSON.stringify({ name, items }) });
    }
    closeMealModal();
    await Promise.all([loadMeals(), loadDay()]);
    showToast("Saved");
  } catch (err) {
    showToast(err.message, true);
  }
}

// ---------- Trends & Smooth Gradient Curves ----------
let _ebGoalKgPerMonth = 0.5;
let _lastEnergyBalance = null;

function renderEnergyBalanceGoalAnswer() {
  const eb = _lastEnergyBalance;
  const ansEl = document.getElementById("eb-goal-answer");
  if (!eb || !eb.sufficient_data || !ansEl) return;
  const delta = Math.round((_ebGoalKgPerMonth * 7700) / 30);
  const target = Math.round(eb.estimated_tdee_kcal + delta);
  const vsCurrent = Math.round(target - eb.avg_intake_kcal);
  const goalTxt =
    _ebGoalKgPerMonth === 0
      ? "maintain your weight"
      : _ebGoalKgPerMonth > 0
        ? `gain ${_ebGoalKgPerMonth.toFixed(1)} kg/month`
        : `lose ${Math.abs(_ebGoalKgPerMonth).toFixed(1)} kg/month`;
  const deltaTxt =
    delta === 0
      ? "right at your baseline"
      : delta > 0
        ? `+${delta} kcal above baseline`
        : `${Math.abs(delta)} kcal below baseline`;
  const currentTxt =
    Math.abs(vsCurrent) < 25
      ? " (about what you eat now)"
      : vsCurrent > 0
        ? ` — ${vsCurrent} kcal more than your current ${eb.avg_intake_kcal} avg`
        : ` — ${Math.abs(vsCurrent)} kcal less than your current ${eb.avg_intake_kcal} avg`;
  ansEl.innerHTML = `To <strong>${goalTxt}</strong>, eat about <strong class="text-slate-900">${target} kcal/day</strong> <span class="text-slate-500">(${deltaTxt}${currentTxt})</span>.`;
}

function renderEnergyBalance(eb, days) {
  _lastEnergyBalance = eb;
  const ebMetaEl = document.getElementById("eb-meta");
  const ebEmptyEl = document.getElementById("eb-empty");
  const ebContentEl = document.getElementById("eb-content");
  if (!eb || !ebMetaEl || !ebEmptyEl || !ebContentEl) return;

  ebMetaEl.textContent = `${days}d · ${eb.food_days} food days · ${eb.weigh_ins} weigh-ins`;
  if (!eb.sufficient_data) {
    ebEmptyEl.classList.remove("hidden");
    ebContentEl.classList.add("hidden");
    return;
  }

  ebEmptyEl.classList.add("hidden");
  ebContentEl.classList.remove("hidden");

  const storyEl = document.getElementById("eb-story");
  if (storyEl) {
    const absBal = Math.abs(eb.daily_balance_kcal);
    const balPhrase =
      absBal < 40
        ? "right around your baseline"
        : eb.daily_balance_kcal > 0
          ? `<strong class="text-emerald-600">${absBal} kcal above</strong> your baseline`
          : `<strong class="text-amber-600">${absBal} kcal below</strong> your baseline`;
    const scalePhrase =
      Math.abs(eb.monthly_rate_kg) < 0.08
        ? "your weight stayed roughly flat"
        : eb.monthly_rate_kg > 0
          ? `gained <strong class="text-emerald-600">+${eb.monthly_rate_kg.toFixed(2)} kg/month</strong>`
          : `lost <strong class="text-amber-600">${Math.abs(eb.monthly_rate_kg).toFixed(2)} kg/month</strong>`;
    storyEl.innerHTML = `You averaged <strong class="text-slate-900">${eb.avg_intake_kcal} kcal/day</strong> (${balPhrase} of <strong class="text-slate-900">${eb.estimated_tdee_kcal} kcal</strong>) and ${scalePhrase}.`;
  }

  document.getElementById("eb-tdee").textContent = `${eb.estimated_tdee_kcal}`;

  const balEl = document.getElementById("eb-balance");
  const balSign = eb.daily_balance_kcal > 0 ? "+" : "";
  balEl.textContent = `${balSign}${eb.daily_balance_kcal} kcal`;
  balEl.className = `num-bold text-lg sm:text-xl mt-1 tabular-nums ${
    Math.abs(eb.daily_balance_kcal) < 40
      ? "text-slate-900"
      : eb.daily_balance_kcal > 0
        ? "text-emerald-600"
        : "text-amber-600"
  }`;
  document.getElementById("eb-balance-sub").textContent =
    Math.abs(eb.daily_balance_kcal) < 40
      ? "right at baseline"
      : eb.daily_balance_kcal > 0
        ? "above baseline / day"
        : "below baseline / day";

  const rateMoEl = document.getElementById("eb-rate-mo");
  const rateSign = eb.monthly_rate_kg > 0 ? "+" : "";
  rateMoEl.textContent = `${rateSign}${eb.monthly_rate_kg.toFixed(2)} kg`;
  rateMoEl.className = `num-bold text-lg sm:text-xl mt-1 tabular-nums ${
    Math.abs(eb.monthly_rate_kg) < 0.08
      ? "text-slate-900"
      : eb.monthly_rate_kg > 0
        ? "text-emerald-600"
        : "text-amber-600"
  }`;
  const wkSign = eb.weekly_rate_kg > 0 ? "+" : "";
  document.getElementById("eb-rate-wk").textContent = `per month (${wkSign}${eb.weekly_rate_kg.toFixed(2)} / wk)`;

  renderEnergyBalanceGoalAnswer();

  const hintEl = document.getElementById("eb-hint");
  if (hintEl) {
    if (days < 14 || eb.weigh_ins < 5) {
      hintEl.textContent = "Tip: 14–30d+ with regular weigh-ins gives a steadier baseline.";
      hintEl.classList.remove("hidden");
    } else {
      hintEl.classList.add("hidden");
    }
  }
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest(".eb-goal-btn");
  if (!btn) return;
  _ebGoalKgPerMonth = parseFloat(btn.dataset.kgMo) || 0;
  document.querySelectorAll(".eb-goal-btn").forEach((b) => {
    b.className =
      b === btn
        ? "eb-goal-btn px-2.5 py-1 rounded-full text-[11px] font-semibold bg-white text-slate-900 shadow-xs transition"
        : "eb-goal-btn px-2.5 py-1 rounded-full text-[11px] font-semibold text-slate-500 hover:bg-white transition";
  });
  renderEnergyBalanceGoalAnswer();
});

async function loadAnalytics() {
  try {
    const data = await api(`/api/analytics?days=${state.analyticsDays}`);
    renderAnalytics(data);
  } catch (err) {
    showToast(err.message, true);
  }
}

function makeAreaGradient(canvasId, rgb, topAlpha = 0.28) {
  const ctx = document.getElementById(canvasId).getContext("2d");
  const grad = ctx.createLinearGradient(0, 0, 0, 220);
  grad.addColorStop(0, `rgba(${rgb}, ${topAlpha})`);
  grad.addColorStop(1, `rgba(${rgb}, 0.0)`);
  return grad;
}

let _lastAnalyticsKey = null;
const _selectedChartIdx = { kcal: null, protein: null, weight: null, water: null };

function updateChartReadout(chart, readoutCfg, unit) {
  const legendEl = document.getElementById(`${readoutCfg.key}-chart-legend`);
  const outEl = document.getElementById(`${readoutCfg.key}-chart-readout`);
  if (!legendEl || !outEl) return;
  const idx = _selectedChartIdx[readoutCfg.key];
  if (idx == null || idx < 0 || !chart.data.labels || idx >= chart.data.labels.length) {
    outEl.classList.add("hidden");
    legendEl.classList.remove("hidden");
    return;
  }
  const fmtVal = (v, dec) => (dec > 0 ? Number(v).toFixed(dec) : Math.round(Number(v)));
  const dateLabel = chart.data.labels[idx];
  const primaryDs = chart.data.datasets.find((d) => d.label === "Daily" || d.label === "Weigh-in");
  const avgDs = chart.data.datasets.find((d) => d.label === "Rolling avg" || d.label === "Trend");
  const primaryVal = primaryDs ? primaryDs.data[idx] : null;
  const avgVal = avgDs ? avgDs.data[idx] : null;
  if (primaryVal == null && avgVal == null) {
    outEl.classList.add("hidden");
    legendEl.classList.remove("hidden");
    return;
  }
  const unitStr = unit ? ` ${unit}` : "";
  const parts = [];
  if (dateLabel) parts.push(`<span class="text-slate-400">${escapeHtml(dateLabel)}</span>`);
  if (primaryVal != null) {
    parts.push(`<span class="font-bold ${readoutCfg.accent}">${fmtVal(primaryVal, readoutCfg.decimals)}${unitStr}</span>`);
  }
  if (avgVal != null) {
    const avgLabel = readoutCfg.key === "weight" ? "Trend" : "Avg";
    parts.push(`<span class="text-slate-400">${avgLabel} ${fmtVal(avgVal, readoutCfg.decimals)}${unitStr}</span>`);
  }
  outEl.innerHTML = parts.join(` <span class="text-slate-300 mx-0.5">·</span> `);
  legendEl.classList.add("hidden");
  outEl.classList.remove("hidden");
}

function renderAnalytics(data) {
  const analyticsKey = `${isDarkTheme() ? "dark" : "light"}:${JSON.stringify(data)}`;
  if (analyticsKey === _lastAnalyticsKey && state.charts.kcal && state.charts.protein && state.charts.weight && state.charts.water) {
    return;
  }
  _lastAnalyticsKey = analyticsKey;

  const s = data.summary;
  const g = data.goals || {};
  const kcalGoal = g.kcal_target || 2200;
  const protGoal = g.protein_g_target || 160;
  const waterGoal = g.water_ml_target || 2500;
  const titleEl = document.getElementById("trends-period-title");
  if (titleEl) titleEl.textContent = `${data.days}-Day Average`;

  // Calories 7d Avg Ring
  document.getElementById("trend-goal-kcal").textContent = Math.round(kcalGoal);
  const diffKcalEl = document.getElementById("trend-diff-kcal");
  if (s.avg_7d_kcal != null) {
    const avgK = Math.round(s.avg_7d_kcal);
    document.getElementById("kpi-kcal").textContent = avgK;
    setRing("trend-ring-kcal", avgK, kcalGoal, "url(#grad-kcal)", "url(#grad-kcal-over)");
    const diff = Math.round(avgK - kcalGoal);
    if (diff > 0) {
      diffKcalEl.textContent = `+${diff} over`;
      diffKcalEl.className = "text-xs font-semibold text-rose-600 mt-0.5";
    } else {
      diffKcalEl.textContent = `${Math.abs(diff)} under`;
      diffKcalEl.className = "text-xs font-semibold text-emerald-600 mt-0.5";
    }
  } else {
    document.getElementById("kpi-kcal").textContent = "—";
    setRing("trend-ring-kcal", 0, kcalGoal, "url(#grad-kcal)");
    diffKcalEl.textContent = "No data";
    diffKcalEl.className = "text-xs font-semibold text-slate-400 mt-0.5";
  }

  // Protein 7d Avg Ring
  document.getElementById("trend-goal-protein").textContent = Math.round(protGoal);
  const diffProtEl = document.getElementById("trend-diff-protein");
  if (s.avg_7d_protein_g != null) {
    const avgP = Math.round(s.avg_7d_protein_g);
    document.getElementById("kpi-protein").textContent = avgP;
    setRing("trend-ring-protein", avgP, protGoal, "url(#grad-protein)");
    const diffP = Math.round(avgP - protGoal);
    if (diffP >= 0) {
      diffProtEl.textContent = diffP === 0 ? "On target" : `+${diffP}g over`;
      diffProtEl.className = "text-xs font-semibold text-emerald-600 mt-0.5";
    } else {
      diffProtEl.textContent = `${Math.abs(diffP)}g under`;
      diffProtEl.className = "text-xs font-semibold text-indigo-500 mt-0.5";
    }
  } else {
    document.getElementById("kpi-protein").textContent = "—";
    setRing("trend-ring-protein", 0, protGoal, "url(#grad-protein)");
    diffProtEl.textContent = "No data";
    diffProtEl.className = "text-xs font-semibold text-slate-400 mt-0.5";
  }

  // Weight 7d Avg Ring
  const goalWEl = document.getElementById("trend-goal-weight");
  const deltaEl = document.getElementById("kpi-delta");
  if (s.avg_7d_weight_kg != null) {
    document.getElementById("kpi-weight").textContent = s.avg_7d_weight_kg.toFixed(1);
    if (g.goal_weight_kg) {
      goalWEl.textContent = `/ ${g.goal_weight_kg.toFixed(1)} kg`;
      const ratio = Math.min(1, Math.max(0.15, 1 - Math.abs(s.avg_7d_weight_kg - g.goal_weight_kg) / Math.max(10, g.goal_weight_kg * 0.25)));
      setRing("trend-ring-weight", ratio * 100, 100, "url(#grad-weight)");
      const wDiff = s.avg_7d_weight_kg - g.goal_weight_kg;
      if (Math.abs(wDiff) < 0.1) {
        deltaEl.textContent = "At goal";
        deltaEl.className = "text-xs font-semibold text-emerald-600 mt-0.5";
      } else if (wDiff > 0) {
        deltaEl.textContent = `+${wDiff.toFixed(1)} kg over`;
        deltaEl.className = "text-xs font-semibold text-amber-600 mt-0.5";
      } else {
        deltaEl.textContent = `${Math.abs(wDiff).toFixed(1)} kg under`;
        deltaEl.className = "text-xs font-semibold text-emerald-600 mt-0.5";
      }
    } else {
      goalWEl.textContent = "kg avg";
      setRing("trend-ring-weight", 100, 100, "url(#grad-weight)");
      if (s.weight_delta_7d_kg != null) {
        const sign = s.weight_delta_7d_kg > 0 ? "+" : "";
        deltaEl.textContent = `${sign}${s.weight_delta_7d_kg.toFixed(2)} kg`;
        deltaEl.className = `text-xs font-semibold mt-0.5 ${s.weight_delta_7d_kg <= 0 ? "text-emerald-600" : "text-amber-600"}`;
      } else {
        deltaEl.textContent = `${data.days}d avg`;
        deltaEl.className = "text-xs font-semibold text-slate-400 mt-0.5";
      }
    }
  } else {
    document.getElementById("kpi-weight").textContent = "—";
    goalWEl.textContent = g.goal_weight_kg ? `/ ${g.goal_weight_kg.toFixed(1)} kg` : "kg";
    setRing("trend-ring-weight", 0, 100, "url(#grad-weight)");
    deltaEl.textContent = "No data";
    deltaEl.className = "text-xs font-semibold text-slate-400 mt-0.5";
  }

  // Water Avg Ring
  const goalWaterEl = document.getElementById("trend-goal-water");
  const diffWaterEl = document.getElementById("trend-diff-water");
  if (goalWaterEl) goalWaterEl.textContent = (waterGoal / 1000).toFixed(1);
  if (s.avg_7d_water_ml != null) {
    document.getElementById("kpi-water").textContent = (s.avg_7d_water_ml / 1000).toFixed(2);
    setRing("trend-ring-water", s.avg_7d_water_ml, waterGoal, "url(#grad-water)");
    const wDiffMl = Math.round(s.avg_7d_water_ml - waterGoal);
    if (wDiffMl >= 0) {
      diffWaterEl.textContent = wDiffMl === 0 ? "On target" : `+${wDiffMl} ml over`;
      diffWaterEl.className = "text-xs font-semibold text-sky-600 mt-0.5";
    } else {
      diffWaterEl.textContent = `${Math.abs(wDiffMl)} ml under`;
      diffWaterEl.className = "text-xs font-semibold text-slate-500 mt-0.5";
    }
  } else {
    document.getElementById("kpi-water").textContent = "—";
    setRing("trend-ring-water", 0, waterGoal, "url(#grad-water)");
    diffWaterEl.textContent = "No data";
    diffWaterEl.className = "text-xs font-semibold text-slate-400 mt-0.5";
  }

  // Expandable Secondary Nutrient Average Bars (matching Today)
  const setTrendBarRow = (valId, goalId, barId, val, goal, decimals = 0) => {
    const valEl = document.getElementById(valId);
    const goalEl = document.getElementById(goalId);
    if (goalEl) goalEl.textContent = Math.round(goal);
    if (val != null) {
      if (valEl) valEl.textContent = decimals > 0 ? Number(val).toFixed(decimals) : Math.round(val);
      setMacroBar(barId, val, goal);
    } else {
      if (valEl) valEl.textContent = "—";
      setMacroBar(barId, 0, goal);
    }
  };
  setTrendBarRow("trend-bar-kcal-val", "trend-bar-kcal-goal", "trend-bar-kcal", s.avg_7d_kcal, kcalGoal, 0);
  setTrendBarRow("trend-bar-protein-val", "trend-bar-protein-goal", "trend-bar-protein", s.avg_7d_protein_g, protGoal, 0);
  setTrendBarRow("trend-sum-carbs", "trend-goal-carbs", "trend-bar-carbs", s.avg_7d_carbs_g, g.carbs_g_target || 250, 0);
  setTrendBarRow("trend-sum-fat", "trend-goal-fat", "trend-bar-fat", s.avg_7d_fat_g, g.fat_g_target || 70, 0);
  setTrendBarRow("trend-sum-fiber", "trend-goal-fiber", "trend-bar-fiber", s.avg_7d_fiber_g, g.fiber_g_target || 30, 1);
  setTrendBarRow("trend-sum-sugar", "trend-goal-sugar", "trend-bar-sugar", s.avg_7d_sugar_g, g.sugar_g_target || 50, 0);
  setTrendBarRow("trend-sum-sodium", "trend-goal-sodium", "trend-bar-sodium", s.avg_7d_sodium_mg, g.sodium_mg_target || 2300, 0);

  // Energy Balance & Baseline Calories
  renderEnergyBalance(data.energy_balance, data.days);

  const labels = data.daily.map((d) => d.date.slice(5).split("-").reverse().join("."));
  const maxIdx = labels.length - 1;
  ["kcal", "protein", "weight", "water"].forEach((k) => {
    if (_selectedChartIdx[k] != null && _selectedChartIdx[k] > maxIdx) _selectedChartIdx[k] = null;
  });

  // Calories: Pure Continuous Waveform Signal (No Corporate Bar Charts)
  if (state.charts.kcal) state.charts.kcal.destroy();
  state.charts.kcal = new Chart(document.getElementById("kcal-chart"), {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "Daily",
          data: data.daily.map((d) => d.kcal),
          borderColor: "rgba(244, 63, 94, 0.35)",
          borderWidth: 1.25,
          tension: 0.25,
          pointRadius: (ctx) => (_selectedChartIdx.kcal === ctx.dataIndex ? 5 : 2.8),
          pointBackgroundColor: (ctx) => (_selectedChartIdx.kcal === ctx.dataIndex ? "#f43f5e" : "#ffffff"),
          pointBorderColor: "#f43f5e",
          pointBorderWidth: 1.5,
          pointHoverRadius: 5,
          spanGaps: true,
          order: 2,
        },
        {
          label: "Rolling avg",
          data: data.daily.map((d) => d.kcal_7d_avg),
          borderColor: "#f43f5e",
          backgroundColor: makeAreaGradient("kcal-chart", "244, 63, 94", 0.16),
          fill: true,
          borderWidth: 2,
          tension: 0.48,
          pointRadius: 0,
          pointHoverRadius: 4,
          spanGaps: true,
          order: 1,
        },
        {
          label: "Target",
          data: labels.map(() => kcalGoal),
          borderColor: "rgba(100, 116, 139, 0.32)",
          borderDash: [3, 5],
          borderWidth: 1,
          pointRadius: 0,
          order: 3,
        },
      ],
    },
    options: smoothChartOptions("kcal", true, { key: "kcal", accent: "text-[#ff6b4a]", decimals: 0 }),
    plugins: [chartCrosshairPlugin],
  });

  // Protein: Pure Continuous Spectral Waveform Signal
  if (state.charts.protein) state.charts.protein.destroy();
  state.charts.protein = new Chart(document.getElementById("protein-chart"), {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: "Daily",
          data: data.daily.map((d) => d.protein_g),
          borderColor: "rgba(79, 70, 229, 0.32)",
          borderWidth: 1.25,
          tension: 0.25,
          pointRadius: (ctx) => (_selectedChartIdx.protein === ctx.dataIndex ? 5 : 2.8),
          pointBackgroundColor: (ctx) => (_selectedChartIdx.protein === ctx.dataIndex ? "#4f46e5" : "#ffffff"),
          pointBorderColor: "#4f46e5",
          pointBorderWidth: 1.5,
          pointHoverRadius: 5,
          spanGaps: true,
          order: 2,
        },
        {
          label: "Rolling avg",
          data: data.daily.map((d) => d.protein_7d_avg),
          borderColor: "#4f46e5",
          backgroundColor: makeAreaGradient("protein-chart", "79, 70, 229", 0.15),
          fill: true,
          borderWidth: 2,
          tension: 0.48,
          pointRadius: 0,
          pointHoverRadius: 4,
          spanGaps: true,
          order: 1,
        },
        {
          label: "Target",
          data: labels.map(() => protGoal),
          borderColor: "rgba(100, 116, 139, 0.32)",
          borderDash: [3, 5],
          borderWidth: 1,
          pointRadius: 0,
          order: 3,
        },
      ],
    },
    options: smoothChartOptions("g", true, { key: "protein", accent: "text-indigo-500", decimals: 0 }),
    plugins: [chartCrosshairPlugin],
  });

  // Weight: Clinical Biometric Trend Curve
  if (state.charts.weight) state.charts.weight.destroy();
  const weightDatasets = [
    {
      label: "Trend",
      data: data.daily.map((d) => d.weight_7d_avg),
      borderColor: "#059669",
      backgroundColor: makeAreaGradient("weight-chart", "5, 150, 105", 0.15),
      fill: true,
      borderWidth: 2,
      tension: 0.4,
      pointRadius: 0,
      pointHoverRadius: 4.5,
      spanGaps: true,
    },
    {
      label: "Weigh-in",
      data: data.daily.map((d) => d.weight_kg),
      borderColor: "#059669",
      backgroundColor: (ctx) => (_selectedChartIdx.weight === ctx.dataIndex ? "#059669" : "#ffffff"),
      borderWidth: 1.8,
      pointRadius: (ctx) => (_selectedChartIdx.weight === ctx.dataIndex ? 5 : 3),
      pointHoverRadius: 5,
      showLine: false,
    },
  ];
  if (g.goal_weight_kg) {
    weightDatasets.push({
      label: "Target",
      data: labels.map(() => g.goal_weight_kg),
      borderColor: "rgba(100, 116, 139, 0.4)",
      borderDash: [4, 4],
      borderWidth: 1.25,
      pointRadius: 0,
    });
  }
  state.charts.weight = new Chart(document.getElementById("weight-chart"), {
    type: "line",
    data: { labels, datasets: weightDatasets },
    options: smoothChartOptions("kg", false, { key: "weight", accent: "text-emerald-600", decimals: 2 }),
    plugins: [chartCrosshairPlugin],
  });

  // Water: Hydration Waveform Signal
  const waterCanvas = document.getElementById("water-chart");
  if (waterCanvas) {
    if (state.charts.water) state.charts.water.destroy();
    state.charts.water = new Chart(waterCanvas, {
      type: "line",
      data: {
        labels,
        datasets: [
          {
            label: "Daily",
            data: data.daily.map((d) => d.water_ml),
            borderColor: "rgba(14, 165, 233, 0.35)",
            borderWidth: 1.25,
            tension: 0.25,
            pointRadius: (ctx) => (_selectedChartIdx.water === ctx.dataIndex ? 5 : 2.8),
            pointBackgroundColor: (ctx) => (_selectedChartIdx.water === ctx.dataIndex ? "#0ea5e9" : "#ffffff"),
            pointBorderColor: "#0ea5e9",
            pointBorderWidth: 1.5,
            pointHoverRadius: 5,
            spanGaps: true,
            order: 2,
          },
          {
            label: "Rolling avg",
            data: data.daily.map((d) => d.water_7d_avg),
            borderColor: "#0284c7",
            backgroundColor: makeAreaGradient("water-chart", "14, 165, 233", 0.16),
            fill: true,
            borderWidth: 2,
            tension: 0.48,
            pointRadius: 0,
            pointHoverRadius: 4,
            spanGaps: true,
            order: 1,
          },
          {
            label: "Target",
            data: labels.map(() => waterGoal),
            borderColor: "rgba(100, 116, 139, 0.32)",
            borderDash: [3, 5],
            borderWidth: 1,
            pointRadius: 0,
            order: 3,
          },
        ],
      },
      options: smoothChartOptions("ml", true, { key: "water", accent: "text-sky-600", decimals: 0 }),
      plugins: [chartCrosshairPlugin],
    });
  }

  // Sync pinned readouts after chart render (e.g. after theme toggle)
  updateChartReadout(state.charts.kcal, { key: "kcal", accent: "text-[#ff6b4a]", decimals: 0 }, "kcal");
  updateChartReadout(state.charts.protein, { key: "protein", accent: "text-indigo-500", decimals: 0 }, "g");
  updateChartReadout(state.charts.weight, { key: "weight", accent: "text-emerald-600", decimals: 2 }, "kg");
  if (state.charts.water) {
    updateChartReadout(state.charts.water, { key: "water", accent: "text-sky-600", decimals: 0 }, "ml");
  }

  // Weekly numbers (inside collapsed details)
  const tbody = document.getElementById("weekly-table-body");
  tbody.innerHTML = [...data.weekly]
    .reverse()
    .map(
      (w) => `
      <tr>
        <td class="py-2 pr-3 font-semibold text-slate-900">${w.week}</td>
        <td class="py-2 pr-3 font-semibold text-[#ff6b4a]">${w.avg_kcal != null ? Math.round(w.avg_kcal) : "—"}</td>
        <td class="py-2 pr-3 font-semibold text-indigo-600">${w.avg_protein_g != null ? `${Math.round(w.avg_protein_g)}g` : "—"}</td>
        <td class="py-2 pr-3 font-semibold text-emerald-600">${w.avg_weight_kg != null ? `${w.avg_weight_kg.toFixed(2)} kg` : "—"}</td>
        <td class="py-2 font-semibold text-sky-600">${w.avg_water_ml != null ? `${Math.round(w.avg_water_ml)} ml` : "—"}</td>
      </tr>`
    )
    .join("");
}

function isDarkTheme() {
  return document.documentElement.getAttribute("data-theme") === "dark";
}

function syncThemeIcons() {
  const dark = isDarkTheme();
  document.querySelectorAll(".icon-moon-sync").forEach((el) => el.classList.toggle("hidden", dark));
  document.querySelectorAll(".icon-sun-sync").forEach((el) => el.classList.toggle("hidden", !dark));
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", dark ? "#0f172a" : "#e6eef9");
}

const chartCrosshairPlugin = {
  id: "chartCrosshair",
  afterDatasetsDraw(chart) {
    const key = chart.options._readoutKey;
    const idx = key ? _selectedChartIdx[key] : null;
    if (idx == null || idx < 0) return;
    const meta = chart.getDatasetMeta(0);
    const el = meta && meta.data ? meta.data[idx] : null;
    if (!el) return;
    const x = el.x;
    const { top, bottom } = chart.chartArea;
    const ctx = chart.ctx;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, bottom);
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = isDarkTheme() ? "rgba(148, 197, 255, 0.30)" : "rgba(15, 37, 68, 0.18)";
    ctx.stroke();
    ctx.restore();
  },
};

function smoothChartOptions(unit, beginAtZero = true, readoutCfg = null) {
  const dark = isDarkTheme();
  return {
    _readoutKey: readoutCfg ? readoutCfg.key : null,
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: "index", intersect: false },
    onHover(event, elements, chart) {
      if (chart && chart.canvas) {
        chart.canvas.style.cursor = elements && elements.length ? "pointer" : "default";
      }
    },
    onClick(event, elements, chart) {
      if (!readoutCfg) return;
      if (!elements || !elements.length) {
        if (_selectedChartIdx[readoutCfg.key] != null) {
          _selectedChartIdx[readoutCfg.key] = null;
          updateChartReadout(chart, readoutCfg, unit);
          chart.update("none");
        }
        return;
      }
      const idx = elements[0].index;
      _selectedChartIdx[readoutCfg.key] = _selectedChartIdx[readoutCfg.key] === idx ? null : idx;
      updateChartReadout(chart, readoutCfg, unit);
      chart.update("none");
    },
    plugins: {
      legend: { display: false },
      tooltip: { enabled: false },
    },
    scales: {
      x: {
        border: { display: false },
        ticks: { color: dark ? "#64748b" : "#94a3b8", maxTicksLimit: 7, font: { family: "Inter, sans-serif", size: 10 } },
        grid: { display: false },
      },
      y: {
        position: "right",
        beginAtZero,
        border: { display: false },
        ticks: {
          color: dark ? "#64748b" : "#94a3b8",
          maxTicksLimit: 5,
          font: { family: "Inter, sans-serif", size: 10 },
          callback: (v) => (unit && unit !== "kcal" ? `${v} ${unit}` : v),
        },
        grid: { color: dark ? "rgba(255, 255, 255, 0.05)" : "#f1f5f9", tickLength: 0 },
      },
    },
  };
}

// ---------- Goals ----------
async function loadGoalsForm() {
  try {
    const g = await api("/api/goals");
    const form = document.getElementById("goals-form");
    Object.entries(g).forEach(([k, v]) => {
      if (form.elements[k]) form.elements[k].value = v ?? "";
    });
  } catch (err) {
    showToast(err.message, true);
  }
}

async function submitGoals(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  const gw = fd.get("goal_weight_kg");
  const payload = {
    kcal_target: parseFloat(fd.get("kcal_target")),
    protein_g_target: parseFloat(fd.get("protein_g_target")),
    carbs_g_target: parseFloat(fd.get("carbs_g_target")),
    fat_g_target: parseFloat(fd.get("fat_g_target")),
    fiber_g_target: parseFloat(fd.get("fiber_g_target")),
    sugar_g_target: parseFloat(fd.get("sugar_g_target")),
    sodium_mg_target: parseFloat(fd.get("sodium_mg_target")),
    water_ml_target: parseInt(fd.get("water_ml_target"), 10),
    goal_weight_kg: gw ? parseFloat(gw) : null,
  };
  try {
    await api("/api/goals", { method: "PUT", body: JSON.stringify(payload) });
    await loadDay();
    showToast("Goals saved");
  } catch (err) {
    showToast(err.message, true);
  }
}

// ---------- Floating Nutrition Coach Chat (24h ephemeral) ----------
const COACH_STORAGE_KEY = "ft_coach_chat_v1";
const COACH_TTL_MS = 24 * 60 * 60 * 1000;
let coachMessages = [];
let coachBusy = false;
let _coachRecorder = null;
let _coachAudioChunks = [];
let _coachTypeTimer = null;

function autoGrowCoachInput(inp) {
  if (!inp) return;
  inp.style.height = "auto";
  const maxH = 140;
  const next = Math.min(maxH, Math.max(36, inp.scrollHeight));
  inp.style.height = `${next}px`;
  inp.style.overflowY = inp.scrollHeight > maxH ? "auto" : "hidden";
}

function setCoachInputStatus(mode, labelText = "Transcribing") {
  const overlay = document.getElementById("coach-status-overlay");
  const label = document.getElementById("coach-status-label");
  const sendBtn = document.getElementById("coach-send-btn");
  const inp = document.getElementById("coach-input");
  if (mode === "transcribing") {
    if (label) label.textContent = labelText;
    if (overlay) overlay.classList.remove("hidden");
    if (sendBtn) sendBtn.disabled = true;
  } else if (mode === "recording") {
    if (overlay) overlay.classList.add("hidden");
    if (inp) inp.placeholder = "Listening...";
    if (sendBtn) sendBtn.disabled = true;
  } else {
    if (overlay) overlay.classList.add("hidden");
    if (inp) inp.placeholder = "Ask or edit something...";
    if (sendBtn) sendBtn.disabled = false;
  }
}

function stopCoachTyping() {
  if (_coachTypeTimer) {
    cancelAnimationFrame(_coachTypeTimer);
    _coachTypeTimer = null;
  }
}

function loadCoachHistory() {
  try {
    const raw = localStorage.getItem(COACH_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.ts || Date.now() - parsed.ts > COACH_TTL_MS) {
      localStorage.removeItem(COACH_STORAGE_KEY);
      return [];
    }
    return Array.isArray(parsed.messages) ? parsed.messages : [];
  } catch {
    return [];
  }
}

function saveCoachHistory() {
  try {
    if (!coachMessages.length) {
      localStorage.removeItem(COACH_STORAGE_KEY);
      return;
    }
    localStorage.setItem(
      COACH_STORAGE_KEY,
      JSON.stringify({ ts: Date.now(), messages: coachMessages.slice(-24) })
    );
  } catch {
    // ignore storage quota errors
  }
}

function formatCoachText(text) {
  let safe = escapeHtml(text || "");
  safe = safe.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  safe = safe.replace(/\n/g, "<br>");
  return safe;
}

function renderCoachMessages(animateIdx = -1) {
  const el = document.getElementById("coach-messages");
  if (!el) return;

  if (!coachMessages.length && !coachBusy) {
    const prompts = [
      "What should I eat for the rest of today?",
      "How balanced was my last 30 days?",
      "High-protein ideas from my library",
    ];
    el.innerHTML = `
      <div class="py-6 px-2 text-center space-y-3">
        <div class="text-xs text-slate-400">Ask for meal ideas, a 30-day nutrition check, or quick edits to your logs &amp; library.</div>
        <div class="flex flex-wrap justify-center gap-1.5 pt-1">
          ${prompts
            .map(
              (p) =>
                `<button type="button" data-prompt="${escapeHtml(p)}" onclick="sendCoachQuickPrompt(this.dataset.prompt)" class="pill-quick !py-1.5 !px-3 !text-xs">${escapeHtml(p)}</button>`
            )
            .join("")}
        </div>
      </div>`;
    return;
  }

  let html = coachMessages
    .map((m, mIdx) => {
      if (m.role === "user") {
        return `
          <div class="flex justify-end">
            <div class="coach-bubble-user px-3.5 py-2 max-w-[85%] break-words">${formatCoachText(m.content)}</div>
          </div>`;
      }
      const actionsHtml = (m.actions || [])
        .map((act, aIdx) => {
          const st = act._status || "pending";
          if (st === "applied") {
            return `
              <div class="coach-action-card px-3 py-2 text-xs flex items-center justify-between gap-2">
                <span class="text-emerald-600 font-semibold">✓ ${escapeHtml(act._result || act.summary)}</span>
              </div>`;
          }
          if (st === "dismissed") {
            return `
              <div class="coach-action-card px-3 py-1.5 text-[11px] text-slate-400 line-through">${escapeHtml(act.summary)}</div>`;
          }
          const disabled = st === "applying" ? "disabled" : "";
          return `
            <div class="coach-action-card px-3 py-2.5 space-y-2 text-xs">
              <div class="font-medium text-slate-800">${escapeHtml(act.summary)}</div>
              <div class="flex items-center justify-end gap-1.5">
                <button type="button" ${disabled} onclick="dismissCoachAction(${mIdx}, ${aIdx})" class="btn-soft !py-1 !px-2.5 text-[11px]">Cancel</button>
                <button type="button" ${disabled} onclick="applyCoachAction(${mIdx}, ${aIdx})" class="btn-accent !py-1 !px-3 text-[11px]">${st === "applying" ? "…" : "Confirm"}</button>
              </div>
            </div>`;
        })
        .join("");

      const isRevealing = mIdx === animateIdx;
      const bubbleCls = isRevealing ? "coach-bubble-ai coach-bubble-reveal" : "coach-bubble-ai";
      const textCls = isRevealing ? "coach-text-curtain" : "";
      const actWrapCls = isRevealing ? "w-full max-w-[92%] space-y-1.5 coach-actions-reveal" : "w-full max-w-[92%] space-y-1.5";
      return `
        <div class="flex flex-col items-start space-y-1.5">
          <div class="${bubbleCls} px-3.5 py-2.5 max-w-[92%] break-words"><div class="${textCls}">${formatCoachText(m.content)}</div></div>
          ${actionsHtml ? `<div class="${actWrapCls}">${actionsHtml}</div>` : ""}
        </div>`;
    })
    .join("");

  if (coachBusy) {
    html += `
      <div class="flex justify-start">
        <div class="coach-bubble-ai px-3.5 py-2.5 inline-flex items-center gap-2 text-xs text-slate-500">
          <span class="pulse-dots" aria-hidden="true"><span></span><span></span><span></span></span>
          <span>Thinking</span>
        </div>
      </div>`;
  }

  el.innerHTML = html;
  el.scrollTo({ top: el.scrollHeight, behavior: animateIdx >= 0 ? "smooth" : "auto" });
}

function setCoachOpen(open) {
  const panel = document.getElementById("coach-panel");
  const iconOpen = document.getElementById("coach-fab-icon-open");
  const iconClose = document.getElementById("coach-fab-icon-close");
  if (!panel) return;
  panel.classList.toggle("hidden", !open);
  if (iconOpen) iconOpen.classList.toggle("hidden", open);
  if (iconClose) iconClose.classList.toggle("hidden", !open);
  if (open) {
    coachMessages = loadCoachHistory();
    renderCoachMessages();
    const inp = document.getElementById("coach-input");
    if (inp && window.innerWidth >= 640) setTimeout(() => inp.focus(), 60);
  }
}

window.sendCoachQuickPrompt = function (text) {
  const inp = document.getElementById("coach-input");
  if (inp) inp.value = text;
  sendCoachMessage();
};

function streamCoachMessage(mIdx) {
  stopCoachTyping();
  renderCoachMessages(mIdx);
}

async function sendCoachMessage() {
  if (coachBusy) return;
  const inp = document.getElementById("coach-input");
  const text = (inp ? inp.value : "").trim();
  if (!text) return;

  stopCoachTyping();
  if (inp) {
    inp.value = "";
    autoGrowCoachInput(inp);
  }
  coachMessages.push({ role: "user", content: text });
  saveCoachHistory();
  coachBusy = true;
  renderCoachMessages();

  let newMsgIdx = -1;
  try {
    const payloadMsgs = coachMessages.slice(-14).map((m) => ({ role: m.role, content: m.content }));
    const res = await api("/api/coach/chat", {
      method: "POST",
      body: JSON.stringify({ messages: payloadMsgs, active_date: state.date }),
    });
    const actions = (res.actions || []).map((a) => ({ ...a, _status: "pending" }));
    coachMessages.push({ role: "assistant", content: res.reply, actions });
    newMsgIdx = coachMessages.length - 1;
    saveCoachHistory();
  } catch (err) {
    coachMessages.push({ role: "assistant", content: `Error: ${err.message || "Chat request failed"}` });
  } finally {
    coachBusy = false;
    if (newMsgIdx >= 0) {
      streamCoachMessage(newMsgIdx);
    } else {
      renderCoachMessages();
    }
  }
}

window.dismissCoachAction = function (mIdx, aIdx) {
  const msg = coachMessages[mIdx];
  if (!msg || !msg.actions || !msg.actions[aIdx]) return;
  msg.actions[aIdx]._status = "dismissed";
  saveCoachHistory();
  renderCoachMessages();
};

window.applyCoachAction = async function (mIdx, aIdx) {
  const msg = coachMessages[mIdx];
  if (!msg || !msg.actions || !msg.actions[aIdx]) return;
  const act = msg.actions[aIdx];
  if (act._status === "applying" || act._status === "applied") return;

  act._status = "applying";
  renderCoachMessages();

  try {
    const res = await api("/api/coach/apply", {
      method: "POST",
      body: JSON.stringify({
        action: { type: act.type, summary: act.summary, params: act.params || {} },
        active_date: state.date,
      }),
    });
    act._status = "applied";
    act._result = res.message || act.summary;
    saveCoachHistory();
    renderCoachMessages();
    showToast(`✓ ${act._result}`);

    const refs = new Set(res.refresh || ["day"]);
    const jobs = [];
    if (refs.has("day")) jobs.push(loadDay());
    if (refs.has("foods")) jobs.push(loadFoods(document.getElementById("food-search")?.value || ""));
    if (refs.has("meals")) jobs.push(loadMeals());
    if (refs.has("goals")) jobs.push(loadGoalsForm());
    if (refs.has("trends") && !document.getElementById("tab-trends").classList.contains("hidden")) {
      jobs.push(loadTrends());
    }
    await Promise.all(jobs);
  } catch (err) {
    act._status = "pending";
    renderCoachMessages();
    showToast(err.message || "Action failed", true);
  }
};

async function toggleCoachVoice() {
  const btn = document.getElementById("coach-voice-btn");
  const inp = document.getElementById("coach-input");
  if (!btn || !inp) return;

  if (_coachRecorder && _coachRecorder.state === "recording") {
    _coachRecorder.stop();
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return showToast("Voice recording not supported in this browser", true);
  }
  try {
    const stream = await getSpeechStream();
    const { recorder, mimeType } = createSpeechRecorder(stream);
    _coachRecorder = recorder;
    _coachAudioChunks = [];
    _coachRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) _coachAudioChunks.push(e.data);
    };
    _coachRecorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      btn.classList.remove("voice-recording");
      btn.disabled = true;
      setCoachInputStatus("transcribing", "Transcribing");
      try {
        const finalMime = _coachRecorder.mimeType || mimeType || "audio/mp4";
        const blob = new Blob(_coachAudioChunks, { type: finalMime });
        if (blob.size < 200) return;
        const b64 = await blobToDataUrl(blob);
        const tRes = await api("/api/transcribe-audio", {
          method: "POST",
          body: JSON.stringify({ audio_base64: b64, mime_type: finalMime }),
        });
        const transcript = ((tRes && (tRes.text || tRes.transcript)) || "").trim();
        if (transcript) {
          inp.value = inp.value ? `${inp.value} ${transcript}` : transcript;
          autoGrowCoachInput(inp);
          inp.focus();
          inp.setSelectionRange(inp.value.length, inp.value.length);
        }
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
        setCoachInputStatus("idle");
        autoGrowCoachInput(inp);
      }
    };
    _coachRecorder.start();
    btn.classList.add("voice-recording");
    setCoachInputStatus("recording");
  } catch {
    showToast("Microphone permission denied", true);
  }
}

function initCoachChat() {
  coachMessages = loadCoachHistory();
  const fab = document.getElementById("coach-fab");
  const closeBtn = document.getElementById("coach-close-btn");
  const clearBtn = document.getElementById("coach-clear-btn");
  const sendBtn = document.getElementById("coach-send-btn");
  const voiceBtn = document.getElementById("coach-voice-btn");
  const inp = document.getElementById("coach-input");
  const panel = document.getElementById("coach-panel");

  if (fab && panel) {
    fab.addEventListener("click", () => setCoachOpen(panel.classList.contains("hidden")));
  }
  if (closeBtn) closeBtn.addEventListener("click", () => setCoachOpen(false));
  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      stopCoachTyping();
      coachMessages = [];
      saveCoachHistory();
      renderCoachMessages();
    });
  }
  if (sendBtn) sendBtn.addEventListener("click", sendCoachMessage);
  if (voiceBtn) voiceBtn.addEventListener("click", toggleCoachVoice);
  if (inp) {
    inp.addEventListener("input", () => autoGrowCoachInput(inp));
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendCoachMessage();
      }
    });
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && panel && !panel.classList.contains("hidden")) {
      setCoachOpen(false);
    }
  });
}

initCoachChat();
init();
