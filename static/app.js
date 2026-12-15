// FoodTracker Frontend (European Metric: g, kg, ml, kcal, mg)

const state = {
  date: toISODate(new Date()),
  activeTab: "today",
  foods: [],
  meals: [],
  dayData: null,
  parsedDraft: null,
  analyticsDays: 30,
  charts: { weight: null, kcal: null, protein: null },
};

function toISODate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatDateDE(iso) {
  const [y, m, d] = iso.split("-");
  return `${d}.${m}.${y}`;
}

function shiftDate(iso, deltaDays) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, m - 1, d + deltaDays);
  return toISODate(dt);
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
  el.className = `fixed top-4 right-4 z-50 px-4 py-2.5 rounded-xl text-sm font-medium shadow-xl border ${
    isError
      ? "bg-rose-950/95 text-rose-200 border-rose-500/40"
      : "bg-emerald-950/95 text-emerald-200 border-emerald-500/40"
  }`;
  el.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add("hidden"), 3200);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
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
    const detail = (data && data.detail) || `Request failed (${res.status})`;
    throw new Error(detail);
  }
  return data;
}

// ---------- Init & Auth ----------
async function init() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  document.getElementById("date-picker").value = state.date;
  bindEvents();
  setupSpeechRecognition();

  try {
    const auth = await api("/api/auth/status");
    const badge = document.getElementById("gemini-badge");
    if (auth.gemini_configured) {
      badge.textContent = "Gemini Ready";
      badge.className = "hidden sm:inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/30";
    } else {
      badge.textContent = "Add GEMINI_API_KEY";
      badge.className = "hidden sm:inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/15 text-amber-300 border border-amber-500/30";
    }
    if (auth.auth_enabled && !auth.authenticated) {
      document.getElementById("login-overlay").classList.remove("hidden");
      return;
    }
    await refreshAll();
  } catch (err) {
    showToast(err.message, true);
  }
}

async function refreshAll() {
  await Promise.all([loadDay(), loadFoods(), loadMeals()]);
  if (state.activeTab === "trends") {
    await loadAnalytics();
  }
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

  // Tabs
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // Date controls
  const picker = document.getElementById("date-picker");
  picker.addEventListener("change", () => {
    if (picker.value) {
      state.date = picker.value;
      loadDay();
      updateWeighInLabel();
    }
  });
  document.getElementById("prev-day-btn").addEventListener("click", () => {
    state.date = shiftDate(state.date, -1);
    picker.value = state.date;
    loadDay();
    updateWeighInLabel();
  });
  document.getElementById("next-day-btn").addEventListener("click", () => {
    state.date = shiftDate(state.date, 1);
    picker.value = state.date;
    loadDay();
    updateWeighInLabel();
  });
  document.getElementById("today-btn").addEventListener("click", () => {
    state.date = toISODate(new Date());
    picker.value = state.date;
    loadDay();
    updateWeighInLabel();
  });

  // Gemini Parse
  document.getElementById("parse-btn").addEventListener("click", handleParseFood);
  document.getElementById("chat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      handleParseFood();
    }
  });
  document.getElementById("cancel-parsed-btn").addEventListener("click", () => {
    state.parsedDraft = null;
    document.getElementById("parsed-preview").classList.add("hidden");
  });
  document.getElementById("confirm-parsed-btn").addEventListener("click", confirmParsedItems);

  // Quick Manual Log
  document.getElementById("open-manual-log-btn").addEventListener("click", () => openQuickLogModal());
  document.getElementById("quick-log-food-select").addEventListener("change", updateQuickLogPreview);
  document.getElementById("quick-log-grams").addEventListener("input", updateQuickLogPreview);
  document.getElementById("quick-log-form").addEventListener("submit", submitQuickLog);

  // Foods Library
  document.getElementById("food-search").addEventListener("input", (e) => loadFoods(e.target.value));
  document.getElementById("new-food-btn").addEventListener("click", () => openFoodModal());
  document.getElementById("food-form").addEventListener("submit", submitFoodForm);
  document.getElementById("autofill-btn").addEventListener("click", handleAutofillFood);
  document.getElementById("salt-converter").addEventListener("input", (e) => {
    const saltG = parseFloat(e.target.value);
    if (!isNaN(saltG) && saltG >= 0) {
      document.getElementById("food-sodium-input").value = Math.round(saltG * 400);
    }
  });

  // Meal Templates
  document.getElementById("new-meal-btn").addEventListener("click", openMealModal);
  document.getElementById("add-meal-row-btn").addEventListener("click", () => addMealIngredientRow());
  document.getElementById("meal-form").addEventListener("submit", submitMealForm);

  // Weight & Trends
  document.getElementById("weight-form").addEventListener("submit", submitWeight);
  document.querySelectorAll(".range-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.analyticsDays = Number(btn.dataset.range);
      document.querySelectorAll(".range-btn").forEach((b) => {
        b.className = b === btn
          ? "range-btn btn-primary !py-1 !px-2.5 text-xs"
          : "range-btn btn-secondary !py-1 !px-2.5 text-xs";
      });
      loadAnalytics();
    });
  });

  // Goals
  document.getElementById("goals-form").addEventListener("submit", submitGoals);
}

function switchTab(tab) {
  state.activeTab = tab;
  ["today", "foods", "trends", "goals"].forEach((t) => {
    document.getElementById(`tab-${t}`).classList.toggle("hidden", t !== tab);
  });
  document.querySelectorAll(".nav-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
  });
  if (tab === "trends") {
    updateWeighInLabel();
    loadAnalytics();
  } else if (tab === "goals") {
    loadGoalsForm();
  } else if (tab === "foods") {
    loadFoods(document.getElementById("food-search").value);
    loadMeals();
  }
}

// ---------- Browser Speech Recognition (optional mic button) ----------
function setupSpeechRecognition() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const btn = document.getElementById("mic-btn");
  if (!SR || !btn) return;
  btn.classList.remove("hidden");

  let recognition = null;
  let listening = false;

  btn.addEventListener("click", () => {
    if (listening && recognition) {
      recognition.stop();
      return;
    }
    recognition = new SR();
    recognition.lang = navigator.language || "de-DE";
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      listening = true;
      btn.classList.add("mic-active");
    };
    recognition.onend = () => {
      listening = false;
      btn.classList.remove("mic-active");
    };
    recognition.onresult = (event) => {
      const transcript = event.results[0][0].transcript;
      const input = document.getElementById("chat-input");
      input.value = input.value ? `${input.value.trim()}, ${transcript}` : transcript;
    };
    recognition.onerror = () => {
      listening = false;
      btn.classList.remove("mic-active");
    };
    recognition.start();
  });
}

// ---------- Day Dashboard ----------
async function loadDay() {
  try {
    const data = await api(`/api/day/${state.date}`);
    state.dayData = data;
    renderDay(data);
  } catch (err) {
    showToast(err.message, true);
  }
}

function setBar(id, val, target, overColor = "bg-rose-500") {
  const el = document.getElementById(id);
  const pct = target > 0 ? Math.min(100, (val / target) * 100) : 0;
  el.style.width = `${pct}%`;
  if (val > target * 1.05 && overColor) {
    el.dataset.origClass = el.dataset.origClass || el.className;
    el.className = `progress-fill ${overColor}`;
  } else if (el.dataset.origClass) {
    el.className = el.dataset.origClass;
  }
}

function renderDay(data) {
  const t = data.totals;
  const g = data.goals;

  document.getElementById("sum-kcal").textContent = Math.round(t.kcal);
  document.getElementById("goal-kcal").textContent = Math.round(g.kcal_target);
  const rem = Math.round(g.kcal_target - t.kcal);
  const remEl = document.getElementById("remaining-kcal");
  if (rem >= 0) {
    remEl.textContent = `${rem} kcal left`;
    remEl.className = "text-sm font-semibold text-emerald-400";
  } else {
    remEl.textContent = `${Math.abs(rem)} kcal over`;
    remEl.className = "text-sm font-semibold text-rose-400";
  }
  document.getElementById("day-weight-pill").textContent =
    data.weight_kg != null ? `Weight: ${data.weight_kg.toFixed(1)} kg` : "Weight: — kg";

  setBar("bar-kcal", t.kcal, g.kcal_target);
  document.getElementById("sum-protein").textContent = Math.round(t.protein_g);
  document.getElementById("goal-protein").textContent = Math.round(g.protein_g_target);
  setBar("bar-protein", t.protein_g, g.protein_g_target, "");

  document.getElementById("sum-carbs").textContent = Math.round(t.carbs_g);
  document.getElementById("goal-carbs").textContent = Math.round(g.carbs_g_target);
  setBar("bar-carbs", t.carbs_g, g.carbs_g_target, "");

  document.getElementById("sum-fat").textContent = Math.round(t.fat_g);
  document.getElementById("goal-fat").textContent = Math.round(g.fat_g_target);
  setBar("bar-fat", t.fat_g, g.fat_g_target, "");

  document.getElementById("sum-fiber").textContent = t.fiber_g.toFixed(1);
  document.getElementById("goal-fiber").textContent = Math.round(g.fiber_g_target);
  document.getElementById("sum-sugar").textContent = t.sugar_g.toFixed(1);
  document.getElementById("goal-sugar").textContent = Math.round(g.sugar_g_target);
  document.getElementById("sum-sodium").textContent = Math.round(t.sodium_mg);
  document.getElementById("goal-sodium").textContent = Math.round(g.sodium_mg_target);
  document.getElementById("sum-water").textContent = data.water_ml;
  document.getElementById("goal-water").textContent = g.water_ml_target;

  // Quick-add pills
  const strip = document.getElementById("quick-foods-strip");
  strip.innerHTML = data.quick_foods
    .map(
      (f) => `
      <button onclick="openQuickLogModal(${f.id})"
        class="px-2.5 py-1 rounded-full text-xs bg-slate-800/90 hover:bg-slate-700 border border-slate-700 text-slate-200 transition">
        + ${escapeHtml(f.name)} <span class="text-slate-400">(${f.default_serving_g}g)</span>
      </button>`
    )
    .join("");

  // Logs grouped by meal
  const mealOrder = [
    { key: "breakfast", label: "🌅 Breakfast" },
    { key: "lunch", label: "☀️ Lunch" },
    { key: "dinner", label: "🌙 Dinner" },
    { key: "snack", label: "🍎 Snacks" },
  ];
  const container = document.getElementById("day-logs-container");
  if (!data.logs.length) {
    container.innerHTML = `<div class="card p-6 text-center text-sm text-slate-400">No foods logged for ${formatDateDE(state.date)} yet. Dictate above or tap a staple!</div>`;
    return;
  }

  container.innerHTML = mealOrder
    .map(({ key, label }) => {
      const items = data.logs.filter((x) => x.meal_type === key);
      if (!items.length) return "";
      const mKcal = Math.round(items.reduce((s, x) => s + x.kcal, 0));
      const mProt = Math.round(items.reduce((s, x) => s + x.protein_g, 0));
      return `
        <div class="card p-3.5 space-y-2">
          <div class="flex items-center justify-between border-b border-slate-800 pb-2">
            <span class="text-sm font-semibold text-white">${label}</span>
            <span class="text-xs text-slate-400"><strong class="text-slate-200">${mKcal} kcal</strong> · ${mProt}g P</span>
          </div>
          <div class="divide-y divide-slate-800/70">
            ${items
              .map(
                (item) => `
              <div class="py-2 flex items-center justify-between gap-2">
                <div class="min-w-0">
                  <div class="flex items-center gap-1.5">
                    <span class="text-sm font-medium text-slate-100 truncate">${escapeHtml(item.food_name)}</span>
                    ${
                      item.source === "ai_estimate"
                        ? `<span class="px-1.5 py-0.5 text-[10px] rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">AI est</span>`
                        : item.source === "ai_matched"
                        ? `<span class="px-1.5 py-0.5 text-[10px] rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">Library</span>`
                        : ""
                    }
                  </div>
                  <div class="text-xs text-slate-400 mt-0.5">
                    ${item.grams} g · <strong class="text-slate-200">${Math.round(item.kcal)} kcal</strong>
                    · P ${item.protein_g}g · C ${item.carbs_g}g · F ${item.fat_g}g
                  </div>
                </div>
                <div class="flex items-center gap-1 shrink-0">
                  <button onclick="editLogGrams(${item.id}, ${item.grams})" class="btn-secondary !px-2 !py-1 text-[11px]" title="Edit grams">✎</button>
                  <button onclick="deleteLog(${item.id})" class="btn-secondary !px-2 !py-1 text-[11px] hover:!bg-rose-900/60 hover:!text-rose-200" title="Delete">✕</button>
                </div>
              </div>`
              )
              .join("")}
          </div>
        </div>`;
    })
    .join("");
}

window.addWater = async function (ml) {
  try {
    await api("/api/water", {
      method: "POST",
      body: JSON.stringify({ log_date: state.date, amount_ml: ml }),
    });
    await loadDay();
  } catch (err) {
    showToast(err.message, true);
  }
};

window.editLogGrams = async function (logId, currentGrams) {
  const input = prompt("New amount in grams (g):", String(currentGrams));
  if (input === null) return;
  const grams = parseFloat(input.replace(",", "."));
  if (isNaN(grams) || grams <= 0) return showToast("Please enter a valid number of grams", true);
  try {
    await api(`/api/logs/${logId}`, { method: "PUT", body: JSON.stringify({ grams }) });
    await loadDay();
    showToast("Updated amount");
  } catch (err) {
    showToast(err.message, true);
  }
};

window.deleteLog = async function (logId) {
  try {
    await api(`/api/logs/${logId}`, { method: "DELETE" });
    await loadDay();
  } catch (err) {
    showToast(err.message, true);
  }
};

// ---------- Gemini AI Parser ----------
async function handleParseFood() {
  const input = document.getElementById("chat-input");
  const text = input.value.trim();
  if (!text) return;

  const btn = document.getElementById("parse-btn");
  const btnText = document.getElementById("parse-btn-text");
  btn.disabled = true;
  btnText.textContent = "Parsing…";

  try {
    const res = await api("/api/parse-food", {
      method: "POST",
      body: JSON.stringify({
        text,
        default_meal_type: document.getElementById("chat-meal-type").value,
        log_date: state.date,
      }),
    });
    state.parsedDraft = res;
    renderParsedDraft();
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
    btnText.textContent = "Parse";
  }
}

function renderParsedDraft() {
  const draft = state.parsedDraft;
  const wrap = document.getElementById("parsed-preview");
  if (!draft) {
    wrap.classList.add("hidden");
    return;
  }
  wrap.classList.remove("hidden");
  document.getElementById("parsed-reply").textContent = draft.reply || "Review parsed items before adding:";
  document.getElementById("parsed-model").textContent = draft.model_used ? `via ${draft.model_used}` : "";

  const list = document.getElementById("parsed-items-list");
  list.innerHTML = draft.items
    .map(
      (item, idx) => `
      <div class="bg-slate-900/90 border border-slate-800 rounded-xl p-3 space-y-2">
        <div class="flex items-start justify-between gap-2">
          <div>
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-sm font-medium text-white">${escapeHtml(item.food_name)}</span>
              ${
                item.source === "ai_matched"
                  ? `<span class="px-1.5 py-0.5 text-[10px] rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">✓ Library Match</span>`
                  : `<span class="px-1.5 py-0.5 text-[10px] rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">AI Estimate</span>`
              }
            </div>
            <div class="text-xs text-slate-400 mt-0.5" id="draft-macros-${idx}">
              ${Math.round(item.kcal)} kcal · P ${item.protein_g}g · C ${item.carbs_g}g · F ${item.fat_g}g
            </div>
          </div>
          <button onclick="removeDraftItem(${idx})" class="text-slate-500 hover:text-rose-400 text-xs">✕</button>
        </div>

        <div class="flex flex-wrap items-center gap-2 text-xs">
          <label class="flex items-center gap-1 text-slate-300">
            <span>Grams:</span>
            <input type="number" step="1" min="1" value="${item.grams}"
              oninput="updateDraftGrams(${idx}, this.value)"
              class="input-dark !py-1 !px-2 w-20 text-xs" />
          </label>
          <select onchange="updateDraftMeal(${idx}, this.value)" class="input-dark !py-1 !px-2 text-xs">
            ${["breakfast", "lunch", "dinner", "snack"]
              .map((m) => `<option value="${m}" ${item.meal_type === m ? "selected" : ""}>${m}</option>`)
              .join("")}
          </select>
          ${
            item.source === "ai_estimate"
              ? `<label class="flex items-center gap-1 text-amber-300 ml-auto">
                  <input type="checkbox" ${item._saveToLib ? "checked" : ""} onchange="toggleSaveToLib(${idx}, this.checked)" class="accent-amber-400" />
                  Save to My Foods
                </label>`
              : ""
          }
        </div>
      </div>`
    )
    .join("");

  const waterRow = document.getElementById("parsed-water-row");
  if (draft.water_ml > 0) {
    waterRow.classList.remove("hidden");
    document.getElementById("parsed-water-val").textContent = draft.water_ml;
    document.getElementById("parsed-water-check").checked = true;
  } else {
    waterRow.classList.add("hidden");
  }
}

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
  if (el) el.textContent = `${Math.round(item.kcal)} kcal · P ${item.protein_g}g · C ${item.carbs_g}g · F ${item.fat_g}g`;
};

window.updateDraftMeal = function (idx, meal) {
  if (state.parsedDraft) state.parsedDraft.items[idx].meal_type = meal;
};

window.toggleSaveToLib = function (idx, checked) {
  if (state.parsedDraft) state.parsedDraft.items[idx]._saveToLib = checked;
};

window.removeDraftItem = function (idx) {
  if (!state.parsedDraft) return;
  state.parsedDraft.items.splice(idx, 1);
  renderParsedDraft();
};

async function confirmParsedItems() {
  const draft = state.parsedDraft;
  if (!draft) return;

  try {
    // Optionally save selected AI estimates to Personal Food Library first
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

    if (draft.items.length > 0) {
      await api("/api/logs/batch", {
        method: "POST",
        body: JSON.stringify({
          items: draft.items.map((it) => ({
            log_date: state.date,
            meal_type: it.meal_type,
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
      });
    }

    if (draft.water_ml > 0 && document.getElementById("parsed-water-check").checked) {
      await api("/api/water", {
        method: "POST",
        body: JSON.stringify({ log_date: state.date, amount_ml: draft.water_ml }),
      });
    }

    state.parsedDraft = null;
    document.getElementById("chat-input").value = "";
    document.getElementById("parsed-preview").classList.add("hidden");
    await Promise.all([loadDay(), loadFoods()]);
    showToast("Logged to day!");
  } catch (err) {
    showToast(err.message, true);
  }
}

// ---------- Quick Log Modal ----------
window.openQuickLogModal = function (foodId = null) {
  const select = document.getElementById("quick-log-food-select");
  select.innerHTML = state.foods
    .map((f) => `<option value="${f.id}">${escapeHtml(f.name)} (${Math.round(f.kcal_per_100g)} kcal/100g)</option>`)
    .join("");
  if (foodId) select.value = String(foodId);
  const chosen = state.foods.find((f) => f.id === Number(select.value));
  document.getElementById("quick-log-grams").value = chosen ? chosen.default_serving_g : 100;
  document.getElementById("quick-log-meal").value = document.getElementById("chat-meal-type").value;
  updateQuickLogPreview();
  document.getElementById("quick-log-modal").classList.remove("hidden");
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
    box.textContent = "Add a food to your library first.";
    return;
  }
  const fac = grams / 100.0;
  box.innerHTML = `<strong>${Math.round(food.kcal_per_100g * fac)} kcal</strong> · Protein ${(food.protein_per_100g * fac).toFixed(1)}g · Carbs ${(food.carbs_per_100g * fac).toFixed(1)}g · Fat ${(food.fat_per_100g * fac).toFixed(1)}g`;
}

async function submitQuickLog(e) {
  e.preventDefault();
  const fid = Number(document.getElementById("quick-log-food-select").value);
  const grams = parseFloat(document.getElementById("quick-log-grams").value);
  const meal_type = document.getElementById("quick-log-meal").value;
  try {
    await api("/api/logs", {
      method: "POST",
      body: JSON.stringify({ log_date: state.date, meal_type, food_id: fid, grams }),
    });
    closeQuickLogModal();
    await loadDay();
    showToast("Food logged!");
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

function renderFoodsList() {
  const list = document.getElementById("foods-list");
  if (!state.foods.length) {
    list.innerHTML = `<div class="card p-6 text-center text-sm text-slate-400">No foods found.</div>`;
    return;
  }
  list.innerHTML = state.foods
    .map(
      (f) => `
      <div class="card p-3 flex items-center justify-between gap-2">
        <div class="min-w-0">
          <div class="flex items-center gap-1.5">
            ${f.is_favorite ? `<span class="text-amber-400 text-xs">★</span>` : ""}
            <span class="text-sm font-medium text-white truncate">${escapeHtml(f.name)}</span>
            ${f.brand ? `<span class="text-xs text-slate-400">(${escapeHtml(f.brand)})</span>` : ""}
          </div>
          <div class="text-xs text-slate-400 mt-0.5">
            Per 100g: <strong class="text-slate-200">${Math.round(f.kcal_per_100g)} kcal</strong>
            · P ${f.protein_per_100g}g · C ${f.carbs_per_100g}g · F ${f.fat_per_100g}g
            · Default ${f.default_serving_g}g
          </div>
        </div>
        <div class="flex items-center gap-1 shrink-0">
          <button onclick="openQuickLogModal(${f.id})" class="btn-secondary !px-2 !py-1 text-xs text-emerald-300" title="Log">+ Log</button>
          <button onclick="openFoodModal(${f.id})" class="btn-secondary !px-2 !py-1 text-xs" title="Edit">✎</button>
          <button onclick="deleteFood(${f.id})" class="btn-secondary !px-2 !py-1 text-xs hover:!bg-rose-900/60" title="Delete">✕</button>
        </div>
      </div>`
    )
    .join("");
}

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
    form.elements.default_serving_g.value = f.default_serving_g;
    form.elements.default_serving_label.value = f.default_serving_label;
    form.elements.kcal_per_100g.value = f.kcal_per_100g;
    form.elements.protein_per_100g.value = f.protein_per_100g;
    form.elements.carbs_per_100g.value = f.carbs_per_100g;
    form.elements.fat_per_100g.value = f.fat_per_100g;
    form.elements.fiber_per_100g.value = f.fiber_per_100g;
    form.elements.sugar_per_100g.value = f.sugar_per_100g;
    form.elements.sodium_mg_per_100g.value = f.sodium_mg_per_100g;
    showToast("Autofilled with Gemini — review before saving!");
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "✨ Autofill";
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
      showToast("Food updated");
    } else {
      await api("/api/foods", { method: "POST", body: JSON.stringify(payload) });
      showToast("Food added to library");
    }
    closeFoodModal();
    await Promise.all([loadFoods(document.getElementById("food-search").value), loadDay()]);
  } catch (err) {
    showToast(err.message, true);
  }
}

window.deleteFood = async function (id) {
  if (!confirm("Delete this food from your library?")) return;
  try {
    await api(`/api/foods/${id}`, { method: "DELETE" });
    await Promise.all([loadFoods(document.getElementById("food-search").value), loadDay()]);
  } catch (err) {
    showToast(err.message, true);
  }
};

// ---------- Meal Templates ----------
async function loadMeals() {
  try {
    state.meals = await api("/api/meals");
    renderMealsList();
  } catch (err) {
    showToast(err.message, true);
  }
}

function renderMealsList() {
  const el = document.getElementById("meals-list");
  if (!state.meals.length) {
    el.innerHTML = `<div class="card p-3.5 text-xs text-slate-400 sm:col-span-2">No saved meals yet. Create combos like "Morning Oats" for 1-tap logging & voice matching.</div>`;
    return;
  }
  el.innerHTML = state.meals
    .map(
      (m) => `
      <div class="card p-3.5 space-y-2">
        <div class="flex items-start justify-between gap-2">
          <div>
            <div class="text-sm font-semibold text-white">${escapeHtml(m.name)}</div>
            <div class="text-xs text-slate-400">${Math.round(m.total_kcal)} kcal · P ${m.total_protein_g}g · C ${m.total_carbs_g}g · F ${m.total_fat_g}g</div>
          </div>
          <div class="flex gap-1">
            <button onclick="logMealTemplate(${m.id})" class="btn-primary !py-1 !px-2.5 text-xs">+ Log</button>
            <button onclick="deleteMeal(${m.id})" class="btn-secondary !py-1 !px-2 text-xs">✕</button>
          </div>
        </div>
        <div class="text-[11px] text-slate-400">${m.items.map((it) => `${it.grams}g ${escapeHtml(it.food_name)}`).join(", ")}</div>
      </div>`
    )
    .join("");
}

window.logMealTemplate = async function (id) {
  try {
    await api(`/api/meals/${id}/log`, {
      method: "POST",
      body: JSON.stringify({
        log_date: state.date,
        meal_type: document.getElementById("chat-meal-type").value,
        multiplier: 1.0,
      }),
    });
    await loadDay();
    showToast("Meal logged to " + formatDateDE(state.date));
  } catch (err) {
    showToast(err.message, true);
  }
};

window.deleteMeal = async function (id) {
  try {
    await api(`/api/meals/${id}`, { method: "DELETE" });
    await loadMeals();
  } catch (err) {
    showToast(err.message, true);
  }
};

function openMealModal() {
  document.getElementById("meal-name").value = "";
  document.getElementById("meal-rows").innerHTML = "";
  addMealIngredientRow();
  addMealIngredientRow();
  document.getElementById("meal-modal").classList.remove("hidden");
}

window.closeMealModal = function () {
  document.getElementById("meal-modal").classList.add("hidden");
};

function addMealIngredientRow() {
  const row = document.createElement("div");
  row.className = "flex gap-2 items-center";
  const options = state.foods
    .map((f) => `<option value="${f.id}">${escapeHtml(f.name)}</option>`)
    .join("");
  row.innerHTML = `
    <select class="meal-food-sel input-dark flex-1 text-xs">${options}</select>
    <input type="number" step="1" min="1" value="100" class="meal-food-g input-dark w-20 text-xs" placeholder="g" />
    <button type="button" onclick="this.parentElement.remove()" class="text-slate-500 hover:text-rose-400">✕</button>
  `;
  document.getElementById("meal-rows").appendChild(row);
}

async function submitMealForm(e) {
  e.preventDefault();
  const name = document.getElementById("meal-name").value.trim();
  const rows = [...document.querySelectorAll("#meal-rows > div")];
  const items = rows
    .map((r) => ({
      food_id: Number(r.querySelector(".meal-food-sel").value),
      grams: parseFloat(r.querySelector(".meal-food-g").value),
    }))
    .filter((it) => it.food_id && it.grams > 0);
  if (!name || !items.length) return showToast("Add a name and at least one ingredient", true);
  try {
    await api("/api/meals", { method: "POST", body: JSON.stringify({ name, items }) });
    closeMealModal();
    await loadMeals();
    showToast("Saved meal template!");
  } catch (err) {
    showToast(err.message, true);
  }
}

// ---------- Weight & Trends ----------
function updateWeighInLabel() {
  const lbl = document.getElementById("weigh-in-date-label");
  if (lbl) lbl.textContent = formatDateDE(state.date);
}

async function submitWeight(e) {
  e.preventDefault();
  const w = parseFloat(document.getElementById("weight-input").value.replace(",", "."));
  if (isNaN(w) || w <= 20) return;
  try {
    await api("/api/weights", {
      method: "POST",
      body: JSON.stringify({ log_date: state.date, weight_kg: w }),
    });
    document.getElementById("weight-input").value = "";
    await Promise.all([loadDay(), loadAnalytics()]);
    showToast(`Saved ${w.toFixed(1)} kg`);
  } catch (err) {
    showToast(err.message, true);
  }
}

async function loadAnalytics() {
  try {
    const data = await api(`/api/analytics?days=${state.analyticsDays}`);
    renderAnalytics(data);
  } catch (err) {
    showToast(err.message, true);
  }
}

function renderAnalytics(data) {
  const s = data.summary;
  document.getElementById("kpi-kcal").textContent = s.avg_7d_kcal != null ? `${Math.round(s.avg_7d_kcal)} kcal` : "—";
  document.getElementById("kpi-protein").textContent = s.avg_7d_protein_g != null ? `${s.avg_7d_protein_g} g` : "—";
  document.getElementById("kpi-weight").textContent = s.avg_7d_weight_kg != null ? `${s.avg_7d_weight_kg.toFixed(1)} kg` : "—";
  const deltaEl = document.getElementById("kpi-delta");
  if (s.weight_delta_7d_kg != null) {
    const sign = s.weight_delta_7d_kg > 0 ? "+" : "";
    deltaEl.textContent = `${sign}${s.weight_delta_7d_kg.toFixed(2)} kg`;
    deltaEl.className = `text-xl font-bold mt-1 ${s.weight_delta_7d_kg <= 0 ? "text-emerald-400" : "text-amber-400"}`;
  } else {
    deltaEl.textContent = "—";
    deltaEl.className = "text-xl font-bold text-slate-400 mt-1";
  }

  const labels = data.daily.map((d) => d.date.slice(5).split("-").reverse().join("."));
  const g = data.goals || {};

  // Weight Chart
  if (state.charts.weight) state.charts.weight.destroy();
  const weightDatasets = [
    {
      label: "Daily Weight (kg)",
      data: data.daily.map((d) => d.weight_kg),
      borderColor: "rgba(148, 163, 184, 0.5)",
      backgroundColor: "#94a3b8",
      pointRadius: 3.5,
      showLine: false,
    },
    {
      label: "7-Day Rolling Avg",
      data: data.daily.map((d) => d.weight_7d_avg),
      borderColor: "#10b981",
      backgroundColor: "rgba(16, 185, 129, 0.12)",
      borderWidth: 2.5,
      tension: 0.3,
      pointRadius: 0,
      spanGaps: true,
    },
  ];
  if (g.goal_weight_kg) {
    weightDatasets.push({
      label: "Goal Weight",
      data: labels.map(() => g.goal_weight_kg),
      borderColor: "rgba(244, 63, 94, 0.6)",
      borderDash: [5, 5],
      borderWidth: 1.5,
      pointRadius: 0,
    });
  }
  state.charts.weight = new Chart(document.getElementById("weight-chart"), {
    type: "line",
    data: { labels, datasets: weightDatasets },
    options: chartOptions("kg"),
  });

  // Calories Chart
  if (state.charts.kcal) state.charts.kcal.destroy();
  state.charts.kcal = new Chart(document.getElementById("kcal-chart"), {
    type: "bar",
    data: {
      labels,
      datasets: [
        {
          type: "bar",
          label: "Daily kcal",
          data: data.daily.map((d) => d.kcal),
          backgroundColor: "rgba(16, 185, 129, 0.35)",
          borderRadius: 4,
        },
        {
          type: "line",
          label: "7-Day Avg",
          data: data.daily.map((d) => d.kcal_7d_avg),
          borderColor: "#34d399",
          borderWidth: 2.5,
          tension: 0.3,
          pointRadius: 0,
          spanGaps: true,
        },
        {
          type: "line",
          label: "Goal",
          data: labels.map(() => g.kcal_target || 2200),
          borderColor: "rgba(251, 191, 36, 0.65)",
          borderDash: [5, 5],
          borderWidth: 1.5,
          pointRadius: 0,
        },
      ],
    },
    options: chartOptions("kcal"),
  });

  // Protein Chart
  if (state.charts.protein) state.charts.protein.destroy();
  state.charts.protein = new Chart(document.getElementById("protein-chart"), {
    type: "bar",
    data: {
      labels,
      datasets: [
        {
          type: "bar",
          label: "Daily Protein (g)",
          data: data.daily.map((d) => d.protein_g),
          backgroundColor: "rgba(56, 189, 248, 0.35)",
          borderRadius: 4,
        },
        {
          type: "line",
          label: "7-Day Avg",
          data: data.daily.map((d) => d.protein_7d_avg),
          borderColor: "#38bdf8",
          borderWidth: 2.5,
          tension: 0.3,
          pointRadius: 0,
          spanGaps: true,
        },
        {
          type: "line",
          label: "Goal",
          data: labels.map(() => g.protein_g_target || 160),
          borderColor: "rgba(251, 191, 36, 0.65)",
          borderDash: [5, 5],
          borderWidth: 1.5,
          pointRadius: 0,
        },
      ],
    },
    options: chartOptions("g"),
  });

  // Weekly Table
  const tbody = document.getElementById("weekly-table-body");
  tbody.innerHTML = [...data.weekly]
    .reverse()
    .map(
      (w) => `
      <tr>
        <td class="py-2 pr-3 font-medium text-white">${w.week}</td>
        <td class="py-2 pr-3 text-slate-400">${w.days_logged}/7</td>
        <td class="py-2 pr-3 text-slate-200">${w.avg_kcal != null ? Math.round(w.avg_kcal) : "—"}</td>
        <td class="py-2 pr-3 text-sky-300">${w.avg_protein_g != null ? `${w.avg_protein_g}g` : "—"}</td>
        <td class="py-2 pr-3 text-amber-300">${w.avg_carbs_g != null ? `${w.avg_carbs_g}g` : "—"}</td>
        <td class="py-2 pr-3 text-rose-300">${w.avg_fat_g != null ? `${w.avg_fat_g}g` : "—"}</td>
        <td class="py-2 text-emerald-300">${w.avg_weight_kg != null ? `${w.avg_weight_kg.toFixed(2)} kg` : "—"}</td>
      </tr>`
    )
    .join("");
}

function chartOptions(unit) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: { labels: { color: "#94a3b8", boxWidth: 10, font: { size: 11 } } },
    },
    scales: {
      x: { ticks: { color: "#64748b", maxTicksLimit: 8, font: { size: 10 } }, grid: { color: "rgba(30,41,59,0.5)" } },
      y: {
        ticks: { color: "#94a3b8", font: { size: 10 }, callback: (v) => `${v} ${unit}` },
        grid: { color: "rgba(30,41,59,0.5)" },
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
    showToast("Goals saved!");
  } catch (err) {
    showToast(err.message, true);
  }
}

init();
