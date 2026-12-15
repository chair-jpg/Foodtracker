// FoodTracker Frontend — Light Minimalist UI (Metric: g, kg, ml, kcal, mg)

const RING_CIRCUMFERENCE = 2 * Math.PI * 50; // r = 50 -> 314.159

const state = {
  date: toISODate(new Date()),
  activeTab: "today",
  foods: [],
  meals: [],
  dayData: null,
  parsedDraft: null,
  expandedLogId: null,
  expandedFoodId: null,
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
  return toISODate(new Date(y, m - 1, d + deltaDays));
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
  el.className = `fixed top-4 right-4 z-50 px-4 py-2.5 rounded-xl text-sm font-medium shadow-lg border ${
    isError
      ? "bg-rose-50 text-rose-700 border-rose-200"
      : "bg-white text-slate-800 border-slate-200"
  }`;
  el.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add("hidden"), 2800);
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

async function refreshAll() {
  await Promise.all([loadDay(), loadFoods(), loadMeals()]);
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

  // Tabs
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // Date switcher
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

  // Toggle secondary nutrients
  document.getElementById("toggle-details-btn").addEventListener("click", () => {
    const box = document.getElementById("more-nutrients");
    const btn = document.getElementById("toggle-details-btn");
    const hidden = box.classList.toggle("hidden");
    btn.textContent = hidden ? "More details ▾" : "Less details ▴";
  });

  // AI Add / Parse
  document.getElementById("parse-btn").addEventListener("click", handleParseFood);
  document.getElementById("chat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) handleParseFood();
  });
  document.getElementById("cancel-parsed-btn").addEventListener("click", () => {
    state.parsedDraft = null;
    document.getElementById("parsed-preview").classList.add("hidden");
  });
  document.getElementById("confirm-parsed-btn").addEventListener("click", confirmParsedItems);

  // Quick Empty Entry (kcal + protein only)
  document.getElementById("open-empty-entry-btn").addEventListener("click", openEmptyEntryModal);
  document.getElementById("empty-entry-form").addEventListener("submit", submitEmptyEntry);

  // Log from Library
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

  // Saved Meals
  document.getElementById("new-meal-btn").addEventListener("click", openMealModal);
  document.getElementById("add-meal-row-btn").addEventListener("click", () => addMealIngredientRow());
  document.getElementById("meal-form").addEventListener("submit", submitMealForm);

  // Trends & Weight
  document.getElementById("weight-form").addEventListener("submit", submitWeight);
  document.querySelectorAll(".range-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.analyticsDays = Number(btn.dataset.range);
      document.querySelectorAll(".range-btn").forEach((b) => {
        b.className = b === btn
          ? "range-btn btn-primary !py-1 !px-2.5 text-xs"
          : "range-btn btn-soft !py-1 !px-2.5 text-xs";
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

// ---------- Rings & Day Dashboard ----------
function setRing(id, current, target, defaultColor, overColor = null) {
  const el = document.getElementById(id);
  const ratio = target > 0 ? Math.min(1, Math.max(0, current / target)) : 0;
  el.style.strokeDashoffset = (RING_CIRCUMFERENCE * (1 - ratio)).toFixed(2);
  if (overColor && current > target * 1.05) {
    el.setAttribute("stroke", overColor);
  } else {
    el.setAttribute("stroke", defaultColor);
  }
}

async function loadDay() {
  try {
    const data = await api(`/api/day/${state.date}`);
    state.dayData = data;
    renderDay(data);
  } catch (err) {
    showToast(err.message, true);
  }
}

function renderDay(data) {
  const t = data.totals;
  const g = data.goals;

  // Calories Ring
  document.getElementById("sum-kcal").textContent = Math.round(t.kcal);
  document.getElementById("goal-kcal").textContent = Math.round(g.kcal_target);
  setRing("ring-kcal", t.kcal, g.kcal_target, "#10b981", "#f43f5e");
  const remKcal = Math.round(g.kcal_target - t.kcal);
  const remKcalEl = document.getElementById("remaining-kcal");
  if (remKcal >= 0) {
    remKcalEl.textContent = `${remKcal} left`;
    remKcalEl.className = "text-[11px] text-emerald-600 mt-0.5";
  } else {
    remKcalEl.textContent = `${Math.abs(remKcal)} over`;
    remKcalEl.className = "text-[11px] text-rose-500 mt-0.5";
  }

  // Protein Ring
  document.getElementById("sum-protein").textContent = Math.round(t.protein_g);
  document.getElementById("goal-protein").textContent = Math.round(g.protein_g_target);
  setRing("ring-protein", t.protein_g, g.protein_g_target, "#6366f1");
  const remProt = Math.round(g.protein_g_target - t.protein_g);
  const remProtEl = document.getElementById("remaining-protein");
  remProtEl.textContent = remProt > 0 ? `${remProt} g left` : "Goal reached";

  // Water Ring
  document.getElementById("sum-water-l").textContent = (data.water_ml / 1000).toFixed(1);
  document.getElementById("goal-water-l").textContent = (g.water_ml_target / 1000).toFixed(1);
  setRing("ring-water", data.water_ml, g.water_ml_target, "#0ea5e9");

  // Secondary details (hidden until expanded)
  document.getElementById("sum-carbs").textContent = Math.round(t.carbs_g);
  document.getElementById("sum-fat").textContent = Math.round(t.fat_g);
  document.getElementById("sum-fiber").textContent = t.fiber_g.toFixed(1);
  document.getElementById("sum-sugar").textContent = t.sugar_g.toFixed(1);
  document.getElementById("sum-sodium").textContent = Math.round(t.sodium_mg);

  // Clean auto-adapting Quick Add pills (top used foods + saved meals)
  const strip = document.getElementById("quick-foods-strip");
  const mealPills = (data.quick_meals || []).map(
    (m) => `<button onclick="logMealTemplate(${m.id})" class="pill-quick">+ ${escapeHtml(m.name)}</button>`
  );
  const foodPills = (data.quick_foods || []).slice(0, 5).map(
    (f) => `<button onclick="openQuickLogModal(${f.id})" class="pill-quick">+ ${escapeHtml(f.name)}</button>`
  );
  strip.innerHTML = [...mealPills, ...foodPills].join("");

  // Flat Chronological Log (no meal buckets, tap to expand details)
  const container = document.getElementById("day-logs-container");
  if (!data.logs.length) {
    container.innerHTML = `<div class="p-6 text-center text-xs text-slate-400">Nothing logged yet</div>`;
    return;
  }

  container.innerHTML = data.logs
    .map((item) => {
      const expanded = state.expandedLogId === item.id;
      const gramsText = item.grams > 0 ? `${item.grams} g` : "";
      return `
        <div class="log-row px-4 py-3" onclick="toggleLogExpand(${item.id})">
          <div class="flex items-center justify-between gap-3">
            <div class="min-w-0">
              <div class="text-sm font-medium text-slate-900 truncate">${escapeHtml(item.food_name)}</div>
              ${gramsText ? `<div class="text-xs text-slate-400">${gramsText}</div>` : ""}
            </div>
            <div class="flex items-center gap-3 shrink-0 text-right">
              <span class="text-sm font-semibold text-slate-900">${Math.round(item.kcal)} <span class="text-xs font-normal text-slate-400">kcal</span></span>
              <span class="text-xs font-medium text-indigo-600 w-12">${Math.round(item.protein_g)}g P</span>
            </div>
          </div>
          ${
            expanded
              ? `<div class="mt-3 pt-2.5 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500" onclick="event.stopPropagation()">
                  <div>C ${item.carbs_g}g · F ${item.fat_g}g · Fiber ${item.fiber_g}g · Sugar ${item.sugar_g}g · Na ${Math.round(item.sodium_mg)}mg</div>
                  <div class="flex items-center gap-1.5">
                    ${
                      item.grams > 0
                        ? `<button onclick="editLogGrams(${item.id}, ${item.grams})" class="btn-soft !py-1 !px-2.5 text-xs">Edit g</button>`
                        : ""
                    }
                    <button onclick="deleteLog(${item.id})" class="btn-soft !py-1 !px-2.5 text-xs !text-rose-600 hover:!bg-rose-50">Delete</button>
                  </div>
                </div>`
              : ""
          }
        </div>`;
    })
    .join("");
}

window.toggleLogExpand = function (id) {
  state.expandedLogId = state.expandedLogId === id ? null : id;
  if (state.dayData) renderDay(state.dayData);
};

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
  const input = prompt("Amount in grams (g):", String(currentGrams));
  if (input === null) return;
  const grams = parseFloat(input.replace(",", "."));
  if (isNaN(grams) || grams <= 0) return showToast("Enter a valid number", true);
  try {
    await api(`/api/logs/${logId}`, { method: "PUT", body: JSON.stringify({ grams }) });
    await loadDay();
  } catch (err) {
    showToast(err.message, true);
  }
};

window.deleteLog = async function (logId) {
  try {
    await api(`/api/logs/${logId}`, { method: "DELETE" });
    state.expandedLogId = null;
    await loadDay();
  } catch (err) {
    showToast(err.message, true);
  }
};

// ---------- AI Add / Parse ----------
async function handleParseFood() {
  const input = document.getElementById("chat-input");
  const text = input.value.trim();
  if (!text) return;

  const btn = document.getElementById("parse-btn");
  const btnText = document.getElementById("parse-btn-text");
  btn.disabled = true;
  btnText.textContent = "Adding…";

  try {
    const res = await api("/api/parse-food", {
      method: "POST",
      body: JSON.stringify({ text, default_meal_type: "snack", log_date: state.date }),
    });
    state.parsedDraft = res;
    renderParsedDraft();
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
    btnText.textContent = "Add";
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

  const list = document.getElementById("parsed-items-list");
  list.innerHTML = draft.items
    .map(
      (item, idx) => `
      <div class="bg-slate-50 border border-slate-200/70 rounded-xl p-3 space-y-2">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-1.5 min-w-0">
            <span class="text-sm font-medium text-slate-900 truncate">${escapeHtml(item.food_name)}</span>
            <span class="px-1.5 py-0.5 text-[10px] rounded-full font-medium ${
              item.source === "ai_matched"
                ? "bg-emerald-50 text-emerald-700"
                : "bg-amber-50 text-amber-700"
            }">${item.source === "ai_matched" ? "Library" : "AI"}</span>
          </div>
          <button onclick="removeDraftItem(${idx})" class="text-slate-400 hover:text-rose-500 text-xs">✕</button>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="flex items-center gap-2">
            <input type="number" step="1" min="1" value="${item.grams}"
              oninput="updateDraftGrams(${idx}, this.value)"
              class="input-clean !py-1 !px-2 w-20 text-xs !bg-white" />
            <span class="text-slate-400">g</span>
            <span id="draft-macros-${idx}" class="text-slate-600 font-medium ml-1">
              ${Math.round(item.kcal)} kcal · ${Math.round(item.protein_g)}g P
            </span>
          </div>
          ${
            item.source === "ai_estimate"
              ? `<label class="flex items-center gap-1 text-slate-500">
                  <input type="checkbox" ${item._saveToLib ? "checked" : ""} onchange="toggleSaveToLib(${idx}, this.checked)" class="accent-emerald-500" />
                  Save to library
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
  if (el) el.textContent = `${Math.round(item.kcal)} kcal · ${Math.round(item.protein_g)}g P`;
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
    showToast("Added");
  } catch (err) {
    showToast(err.message, true);
  }
}

// ---------- Quick Empty Entry (Calories & Protein) ----------
function openEmptyEntryModal() {
  document.getElementById("empty-entry-form").reset();
  document.getElementById("empty-entry-modal").classList.remove("hidden");
  setTimeout(() => document.getElementById("empty-kcal").focus(), 40);
}

window.closeEmptyEntryModal = function () {
  document.getElementById("empty-entry-modal").classList.add("hidden");
};

async function submitEmptyEntry(e) {
  e.preventDefault();
  const kcal = parseFloat(document.getElementById("empty-kcal").value) || 0;
  const protein_g = parseFloat(document.getElementById("empty-protein").value) || 0;
  const label = document.getElementById("empty-label").value.trim() || "Quick entry";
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
    closeEmptyEntryModal();
    await loadDay();
    showToast("Added");
  } catch (err) {
    showToast(err.message, true);
  }
}

// ---------- Log From Library Modal ----------
window.openQuickLogModal = function (foodId = null) {
  const select = document.getElementById("quick-log-food-select");
  select.innerHTML = state.foods
    .map((f) => `<option value="${f.id}">${escapeHtml(f.name)}</option>`)
    .join("");
  if (foodId) select.value = String(foodId);
  const chosen = state.foods.find((f) => f.id === Number(select.value));
  document.getElementById("quick-log-grams").value = chosen ? chosen.default_serving_g : 100;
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
    box.textContent = "Add a food first.";
    return;
  }
  const fac = grams / 100.0;
  box.innerHTML = `<strong class="text-slate-900">${Math.round(food.kcal_per_100g * fac)} kcal</strong> · <span class="text-indigo-600 font-medium">${(food.protein_per_100g * fac).toFixed(1)} g protein</span>`;
}

async function submitQuickLog(e) {
  e.preventDefault();
  const fid = Number(document.getElementById("quick-log-food-select").value);
  const grams = parseFloat(document.getElementById("quick-log-grams").value);
  try {
    await api("/api/logs", {
      method: "POST",
      body: JSON.stringify({ log_date: state.date, meal_type: "snack", food_id: fid, grams }),
    });
    closeQuickLogModal();
    await loadDay();
    showToast("Added");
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
    list.innerHTML = `<div class="p-6 text-center text-xs text-slate-400">No foods found</div>`;
    return;
  }
  list.innerHTML = state.foods
    .map((f) => {
      const expanded = state.expandedFoodId === f.id;
      return `
        <div class="log-row px-4 py-3" onclick="toggleFoodExpand(${f.id})">
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="text-sm font-medium text-slate-900 truncate">${escapeHtml(f.name)}</div>
              <div class="text-xs text-slate-400">${Math.round(f.kcal_per_100g)} kcal · ${f.protein_per_100g}g P</div>
            </div>
            <button onclick="event.stopPropagation(); openQuickLogModal(${f.id})" class="pill-quick shrink-0">+ Add</button>
          </div>
          ${
            expanded
              ? `<div class="mt-2.5 pt-2.5 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500" onclick="event.stopPropagation()">
                  <div>C ${f.carbs_per_100g}g · F ${f.fat_per_100g}g · Default ${f.default_serving_g}g</div>
                  <div class="flex gap-1.5">
                    <button onclick="openFoodModal(${f.id})" class="btn-soft !py-1 !px-2.5 text-xs">Edit</button>
                    <button onclick="deleteFood(${f.id})" class="btn-soft !py-1 !px-2.5 text-xs !text-rose-600 hover:!bg-rose-50">Delete</button>
                  </div>
                </div>`
              : ""
          }
        </div>`;
    })
    .join("");
}

window.toggleFoodExpand = function (id) {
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

window.deleteFood = async function (id) {
  if (!confirm("Delete this food?")) return;
  try {
    await api(`/api/foods/${id}`, { method: "DELETE" });
    state.expandedFoodId = null;
    await Promise.all([loadFoods(document.getElementById("food-search").value), loadDay()]);
  } catch (err) {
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
    .map(
      (m) => `
      <div class="card p-3.5 flex items-center justify-between gap-2">
        <div class="min-w-0">
          <div class="text-sm font-medium text-slate-900 truncate">${escapeHtml(m.name)}</div>
          <div class="text-xs text-slate-400">${Math.round(m.total_kcal)} kcal · ${Math.round(m.total_protein_g)}g P</div>
        </div>
        <div class="flex gap-1.5 shrink-0">
          <button onclick="logMealTemplate(${m.id})" class="pill-quick">+ Add</button>
          <button onclick="deleteMeal(${m.id})" class="text-slate-400 hover:text-rose-500 text-xs px-1">✕</button>
        </div>
      </div>`
    )
    .join("");
}

window.logMealTemplate = async function (id) {
  try {
    await api(`/api/meals/${id}/log`, {
      method: "POST",
      body: JSON.stringify({ log_date: state.date, meal_type: "snack", multiplier: 1.0 }),
    });
    await loadDay();
    showToast("Added");
  } catch (err) {
    showToast(err.message, true);
  }
};

window.deleteMeal = async function (id) {
  try {
    await api(`/api/meals/${id}`, { method: "DELETE" });
    await Promise.all([loadMeals(), loadDay()]);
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
    <select class="meal-food-sel input-clean flex-1 text-xs">${options}</select>
    <input type="number" step="1" min="1" value="100" class="meal-food-g input-clean w-20 text-xs" placeholder="g" />
    <button type="button" onclick="this.parentElement.remove()" class="text-slate-400 hover:text-rose-500">✕</button>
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
  if (!name || !items.length) return showToast("Add a name and ingredient", true);
  try {
    await api("/api/meals", { method: "POST", body: JSON.stringify({ name, items }) });
    closeMealModal();
    await Promise.all([loadMeals(), loadDay()]);
    showToast("Saved");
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
    showToast(`${w.toFixed(1)} kg saved`);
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
  document.getElementById("kpi-kcal").textContent = s.avg_7d_kcal != null ? `${Math.round(s.avg_7d_kcal)}` : "—";
  document.getElementById("kpi-protein").textContent = s.avg_7d_protein_g != null ? `${s.avg_7d_protein_g} g` : "—";
  document.getElementById("kpi-weight").textContent = s.avg_7d_weight_kg != null ? `${s.avg_7d_weight_kg.toFixed(1)} kg` : "—";
  const deltaEl = document.getElementById("kpi-delta");
  if (s.weight_delta_7d_kg != null) {
    const sign = s.weight_delta_7d_kg > 0 ? "+" : "";
    deltaEl.textContent = `${sign}${s.weight_delta_7d_kg.toFixed(2)} kg`;
    deltaEl.className = `text-lg font-bold mt-0.5 ${s.weight_delta_7d_kg <= 0 ? "text-emerald-600" : "text-amber-600"}`;
  } else {
    deltaEl.textContent = "—";
    deltaEl.className = "text-lg font-bold text-slate-400 mt-0.5";
  }

  const labels = data.daily.map((d) => d.date.slice(5).split("-").reverse().join("."));
  const g = data.goals || {};

  // Weight Chart
  if (state.charts.weight) state.charts.weight.destroy();
  const weightDatasets = [
    {
      label: "Daily (kg)",
      data: data.daily.map((d) => d.weight_kg),
      backgroundColor: "#94a3b8",
      pointRadius: 3,
      showLine: false,
    },
    {
      label: "7d Avg",
      data: data.daily.map((d) => d.weight_7d_avg),
      borderColor: "#10b981",
      borderWidth: 2.5,
      tension: 0.35,
      pointRadius: 0,
      spanGaps: true,
    },
  ];
  if (g.goal_weight_kg) {
    weightDatasets.push({
      label: "Goal",
      data: labels.map(() => g.goal_weight_kg),
      borderColor: "rgba(244, 63, 94, 0.45)",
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
          label: "Daily",
          data: data.daily.map((d) => d.kcal),
          backgroundColor: "rgba(16, 185, 129, 0.22)",
          borderRadius: 6,
        },
        {
          type: "line",
          label: "7d Avg",
          data: data.daily.map((d) => d.kcal_7d_avg),
          borderColor: "#059669",
          borderWidth: 2.5,
          tension: 0.35,
          pointRadius: 0,
          spanGaps: true,
        },
        {
          type: "line",
          label: "Goal",
          data: labels.map(() => g.kcal_target || 2200),
          borderColor: "rgba(148, 163, 184, 0.65)",
          borderDash: [5, 5],
          borderWidth: 1.5,
          pointRadius: 0,
        },
      ],
    },
    options: chartOptions(""),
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
          label: "Daily",
          data: data.daily.map((d) => d.protein_g),
          backgroundColor: "rgba(99, 102, 241, 0.22)",
          borderRadius: 6,
        },
        {
          type: "line",
          label: "7d Avg",
          data: data.daily.map((d) => d.protein_7d_avg),
          borderColor: "#4f46e5",
          borderWidth: 2.5,
          tension: 0.35,
          pointRadius: 0,
          spanGaps: true,
        },
        {
          type: "line",
          label: "Goal",
          data: labels.map(() => g.protein_g_target || 160),
          borderColor: "rgba(148, 163, 184, 0.65)",
          borderDash: [5, 5],
          borderWidth: 1.5,
          pointRadius: 0,
        },
      ],
    },
    options: chartOptions("g"),
  });

  // Weekly Table (focused on kcal, protein, weight)
  const tbody = document.getElementById("weekly-table-body");
  tbody.innerHTML = [...data.weekly]
    .reverse()
    .map(
      (w) => `
      <tr>
        <td class="py-2 pr-3 font-medium text-slate-900">${w.week}</td>
        <td class="py-2 pr-3 text-slate-400">${w.days_logged}/7</td>
        <td class="py-2 pr-3 text-slate-800">${w.avg_kcal != null ? Math.round(w.avg_kcal) : "—"}</td>
        <td class="py-2 pr-3 text-indigo-600 font-medium">${w.avg_protein_g != null ? `${w.avg_protein_g}g` : "—"}</td>
        <td class="py-2 text-emerald-600 font-medium">${w.avg_weight_kg != null ? `${w.avg_weight_kg.toFixed(2)} kg` : "—"}</td>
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
      legend: { labels: { color: "#64748b", boxWidth: 10, font: { size: 11 } } },
    },
    scales: {
      x: { ticks: { color: "#94a3b8", maxTicksLimit: 8, font: { size: 10 } }, grid: { display: false } },
      y: {
        ticks: { color: "#94a3b8", font: { size: 10 }, callback: (v) => (unit ? `${v} ${unit}` : v) },
        grid: { color: "#f1f5f9" },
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

init();
