import React, { useState, useEffect, useRef, useCallback } from "react";

// ---------------------------------------------------------------------------
// Calorie Ledger — a daily calorie *budget* tracker.
// Food = debits, exercise = credits, Budget - Food + Exercise = Remaining.
// Persists via window.storage; estimates nutrition via the Claude API.
// ---------------------------------------------------------------------------

const T = {
  paper: "#FAF8F4",
  ink: "#1C1B18",
  sub: "#6B675E",
  faint: "#9A958A",
  line: "#E7E2D8",
  card: "#FFFFFF",
  credit: "#0E7C66",   // remaining / under budget / exercise
  creditSoft: "#E3F0EB",
  debit: "#C4502E",    // over budget
  protein: "#3B6EA5",
  carbs: "#C98A1E",
  fat: "#8B5CA8",
  track: "#ECE7DC",
};
const MONO = 'ui-monospace, SFMono-Regular, Menlo, "Roboto Mono", monospace';
const SANS = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

// ---- math -----------------------------------------------------------------
const ACTIVITY = {
  sedentary: { f: 1.2, label: "Sedentary — little/no exercise" },
  light: { f: 1.375, label: "Light — 1–3 days/week" },
  moderate: { f: 1.55, label: "Moderate — 3–5 days/week" },
  active: { f: 1.725, label: "Active — 6–7 days/week" },
  veryActive: { f: 1.9, label: "Very active — hard daily training" },
};
// kcal/day deficit (loss) or surplus (gain) per pace
const PACE = {
  gentle: { kcal: 275, label: "Gentle · ~0.25 kg / 0.5 lb per week" },
  moderate: { kcal: 500, label: "Steady · ~0.45 kg / 1 lb per week" },
  ambitious: { kcal: 750, label: "Ambitious · ~0.7 kg / 1.5 lb per week" },
};

function computeBudget(p) {
  const { age, sex, heightCm, weightKg, goalKg, activity, pace } = p;
  const s = sex === "male" ? 5 : -161;
  const bmr = 10 * weightKg + 6.25 * heightCm - 5 * age + s;
  const tdee = bmr * (ACTIVITY[activity]?.f || 1.2);
  let direction = "maintain";
  if (goalKg < weightKg - 0.5) direction = "lose";
  else if (goalKg > weightKg + 0.5) direction = "gain";
  const delta = direction === "maintain" ? 0 : PACE[pace]?.kcal || 0;
  let budget = direction === "lose" ? tdee - delta : direction === "gain" ? tdee + delta : tdee;
  // Responsible floor — never recommend an unsafe target.
  const floor = sex === "male" ? 1500 : 1200;
  let floored = false;
  if (budget < floor) { budget = floor; floored = true; }
  return {
    bmr: Math.round(bmr), tdee: Math.round(tdee),
    budget: Math.round(budget), direction, floored,
  };
}

function macroTargets(budget, split) {
  const { p, c, f } = split;
  return {
    protein: Math.round((budget * p) / 100 / 4),
    carbs: Math.round((budget * c) / 100 / 4),
    fat: Math.round((budget * f) / 100 / 9),
  };
}

// ---- storage --------------------------------------------------------------
const hasStore = typeof window !== "undefined" && window.storage;
const mem = {};
async function sGet(key) {
  if (!hasStore) return mem[key] ?? null;
  try { const r = await window.storage.get(key); return r ? r.value : null; }
  catch { return null; }
}
async function sSet(key, value) {
  if (!hasStore) { mem[key] = value; return; }
  try { await window.storage.set(key, value); } catch (e) { console.error(e); }
}

const todayKey = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const prettyDate = (k) => {
  const [y, m, d] = k.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  const t = todayKey();
  if (k === t) return "Today";
  return dt.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
};
const shiftDate = (k, days) => {
  const [y, m, d] = k.split("-").map(Number);
  const dt = new Date(y, m - 1, d + days);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
};

// ---- AI helpers -----------------------------------------------------------
async function callClaude(content) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 1000,
      messages: [{ role: "user", content }],
    }),
  });
  const data = await res.json();
  const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
  const clean = text.replace(/```json/gi, "").replace(/```/g, "").trim();
  return JSON.parse(clean);
}

async function estimateFoodText(desc) {
  const prompt =
    `Estimate nutrition for what a person ate: "${desc}". ` +
    `Use typical portion sizes if none given. Return ONLY raw JSON, no prose, no markdown. ` +
    `Schema: {"items":[{"name":string,"calories":number,"protein":number,"carbs":number,"fat":number}]} ` +
    `where protein/carbs/fat are grams.`;
  const r = await callClaude(prompt);
  return r.items || [];
}
async function estimateFoodImage(base64, mediaType) {
  const content = [
    { type: "image", source: { type: "base64", media_type: mediaType, data: base64 } },
    { type: "text", text:
      `Identify the foods in this photo and estimate nutrition for the visible portion. ` +
      `Return ONLY raw JSON, no prose, no markdown. ` +
      `Schema: {"items":[{"name":string,"calories":number,"protein":number,"carbs":number,"fat":number}]} (grams).` },
  ];
  const r = await callClaude(content);
  return r.items || [];
}
async function estimateExercise(desc, weightKg) {
  const prompt =
    `A person weighing ${Math.round(weightKg)} kg did: "${desc}". Estimate calories burned. ` +
    `Return ONLY raw JSON, no prose, no markdown. ` +
    `Schema: {"items":[{"name":string,"minutes":number,"calories":number}]}.`;
  const r = await callClaude(prompt);
  return r.items || [];
}

// ---- small UI atoms -------------------------------------------------------
const uid = () => Math.random().toString(36).slice(2, 9);
const fmt = (n) => Math.round(n).toLocaleString();

function Field({ label, children, hint }) {
  return (
    <label style={{ display: "block", marginBottom: 16 }}>
      <div style={{ fontSize: 12, fontWeight: 600, color: T.sub, letterSpacing: ".04em", textTransform: "uppercase", marginBottom: 6 }}>{label}</div>
      {children}
      {hint && <div style={{ fontSize: 12, color: T.faint, marginTop: 4 }}>{hint}</div>}
    </label>
  );
}
const inputStyle = {
  width: "100%", boxSizing: "border-box", padding: "11px 12px", fontSize: 15,
  border: `1px solid ${T.line}`, borderRadius: 10, background: T.card, color: T.ink,
  fontFamily: SANS, outline: "none",
};
const numStyle = { ...inputStyle, fontFamily: MONO, fontVariantNumeric: "tabular-nums" };

function Seg({ value, onChange, options }) {
  return (
    <div style={{ display: "flex", gap: 4, background: T.track, padding: 4, borderRadius: 12 }}>
      {options.map((o) => (
        <button key={o.v} onClick={() => onChange(o.v)}
          style={{
            flex: 1, padding: "8px 6px", fontSize: 13, fontWeight: 600, cursor: "pointer",
            border: "none", borderRadius: 9, fontFamily: SANS,
            background: value === o.v ? T.card : "transparent",
            color: value === o.v ? T.ink : T.sub,
            boxShadow: value === o.v ? "0 1px 2px rgba(0,0,0,.08)" : "none",
          }}>{o.l}</button>
      ))}
    </div>
  );
}

// ---- the budget arc (hero chart) -----------------------------------------
function BudgetArc({ budget, food, exercise }) {
  const remaining = budget - food + exercise;
  const effective = budget + exercise;          // total you may eat today
  const over = remaining < 0;
  const frac = effective > 0 ? Math.min(food / effective, 1) : 0;
  const r = 82, sw = 16, C = 2 * Math.PI * r, sweep = 0.75; // 270°
  const trackLen = C * sweep;
  const fillLen = trackLen * frac;
  const arcColor = over ? T.debit : T.credit;
  return (
    <div style={{ position: "relative", width: 220, height: 200, margin: "0 auto" }}>
      <svg viewBox="0 0 200 200" width="220" height="200">
        <g transform="rotate(135 100 100)">
          <circle cx="100" cy="100" r={r} fill="none" stroke={T.track} strokeWidth={sw}
            strokeLinecap="round" strokeDasharray={`${trackLen} ${C}`} />
          <circle cx="100" cy="100" r={r} fill="none" stroke={arcColor} strokeWidth={sw}
            strokeLinecap="round" strokeDasharray={`${fillLen} ${C}`}
            style={{ transition: "stroke-dasharray .5s ease, stroke .3s ease" }} />
        </g>
      </svg>
      <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column",
        alignItems: "center", justifyContent: "center", paddingBottom: 14 }}>
        <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: ".08em", textTransform: "uppercase",
          color: over ? T.debit : T.sub }}>{over ? "Over budget" : "Remaining"}</div>
        <div style={{ fontFamily: MONO, fontVariantNumeric: "tabular-nums", fontSize: 44, fontWeight: 700,
          color: over ? T.debit : T.ink, lineHeight: 1.05 }}>{fmt(Math.abs(remaining))}</div>
        <div style={{ fontSize: 12, color: T.faint }}>of {fmt(budget)} kcal</div>
      </div>
    </div>
  );
}

function LedgerRow({ label, value, color, sign }) {
  return (
    <div style={{ flex: 1, textAlign: "center" }}>
      <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: ".06em", textTransform: "uppercase", color: T.faint }}>{label}</div>
      <div style={{ fontFamily: MONO, fontVariantNumeric: "tabular-nums", fontSize: 18, fontWeight: 700, color: color || T.ink }}>
        {sign}{fmt(value)}
      </div>
    </div>
  );
}

// ---- macros donut ---------------------------------------------------------
function MacroDonut({ protein, carbs, fat, targets }) {
  const pc = protein * 4, cc = carbs * 4, fc = fat * 9;
  const total = pc + cc + fc;
  const r = 58, sw = 20, C = 2 * Math.PI * r;
  const segs = total > 0
    ? [{ c: T.protein, frac: pc / total }, { c: T.carbs, frac: cc / total }, { c: T.fat, frac: fc / total }]
    : [];
  let offset = 0;
  const rows = [
    { name: "Protein", color: T.protein, g: protein, t: targets.protein },
    { name: "Carbs", color: T.carbs, g: carbs, t: targets.carbs },
    { name: "Fat", color: T.fat, g: fat, t: targets.fat },
  ];
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 18, flexWrap: "wrap" }}>
      <div style={{ position: "relative", width: 150, height: 150 }}>
        <svg viewBox="0 0 150 150" width="150" height="150">
          <g transform="rotate(-90 75 75)">
            <circle cx="75" cy="75" r={r} fill="none" stroke={T.track} strokeWidth={sw} />
            {segs.map((s, i) => {
              const len = s.frac * C;
              const el = (
                <circle key={i} cx="75" cy="75" r={r} fill="none" stroke={s.c} strokeWidth={sw}
                  strokeDasharray={`${len} ${C}`} strokeDashoffset={-offset}
                  style={{ transition: "stroke-dasharray .5s ease" }} />
              );
              offset += len;
              return el;
            })}
          </g>
        </svg>
        <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center" }}>
          <div style={{ fontFamily: MONO, fontVariantNumeric: "tabular-nums", fontSize: 22, fontWeight: 700, color: T.ink }}>{fmt(total)}</div>
          <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: ".06em", textTransform: "uppercase", color: T.faint }}>kcal · macros</div>
        </div>
      </div>
      <div style={{ flex: 1, minWidth: 170 }}>
        {rows.map((row) => {
          const pct = row.t > 0 ? Math.min((row.g / row.t) * 100, 100) : 0;
          return (
            <div key={row.name} style={{ marginBottom: 12 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 4 }}>
                <span style={{ fontSize: 13, fontWeight: 600, color: T.ink, display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={{ width: 9, height: 9, borderRadius: 3, background: row.color, display: "inline-block" }} />
                  {row.name}
                </span>
                <span style={{ fontFamily: MONO, fontVariantNumeric: "tabular-nums", fontSize: 13, color: T.sub }}>
                  {fmt(row.g)}<span style={{ color: T.faint }}> / {fmt(row.t)} g</span>
                </span>
              </div>
              <div style={{ height: 6, background: T.track, borderRadius: 3, overflow: "hidden" }}>
                <div style={{ width: `${pct}%`, height: "100%", background: row.color, borderRadius: 3, transition: "width .5s ease" }} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Card({ children, style }) {
  return (
    <div style={{ background: T.card, border: `1px solid ${T.line}`, borderRadius: 18, padding: 20,
      boxShadow: "0 1px 2px rgba(28,27,24,.04)", ...style }}>{children}</div>
  );
}
function Pill({ children, onClick, active, color }) {
  return (
    <button onClick={onClick} style={{
      padding: "8px 14px", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: SANS,
      border: `1px solid ${active ? (color || T.ink) : T.line}`, borderRadius: 999,
      background: active ? (color || T.ink) : T.card, color: active ? "#fff" : T.sub,
    }}>{children}</button>
  );
}

// ---- onboarding -----------------------------------------------------------
function Onboarding({ onDone, initial }) {
  const [units, setUnits] = useState(initial?.units || "metric");
  const [sex, setSex] = useState(initial?.sex || "female");
  const [age, setAge] = useState(initial?.age || "");
  const [cm, setCm] = useState(initial ? initial.heightCm : "");
  const [ft, setFt] = useState(initial ? Math.floor(initial.heightCm / 2.54 / 12) : "");
  const [inch, setInch] = useState(initial ? Math.round((initial.heightCm / 2.54) % 12) : "");
  const [w, setW] = useState(initial ? (initial.units === "imperial" ? Math.round(initial.weightKg / 0.453592) : initial.weightKg) : "");
  const [goal, setGoal] = useState(initial ? (initial.units === "imperial" ? Math.round(initial.goalKg / 0.453592) : initial.goalKg) : "");
  const [activity, setActivity] = useState(initial?.activity || "light");
  const [pace, setPace] = useState(initial?.pace || "moderate");

  const toKg = (v) => (units === "imperial" ? Number(v) * 0.453592 : Number(v));
  const heightCm = units === "imperial" ? (Number(ft) * 12 + Number(inch)) * 2.54 : Number(cm);

  const valid = age && heightCm > 0 && w && goal;

  function submit() {
    const profile = {
      units, sex, age: Number(age), heightCm: Math.round(heightCm),
      weightKg: Math.round(toKg(w) * 10) / 10, goalKg: Math.round(toKg(goal) * 10) / 10,
      activity, pace, split: initial?.split || { p: 30, c: 40, f: 30 },
    };
    const calc = computeBudget(profile);
    onDone({ ...profile, ...calc });
  }

  return (
    <div style={{ maxWidth: 460, margin: "0 auto", padding: "8px 4px" }}>
      <div style={{ fontSize: 12, fontWeight: 700, letterSpacing: ".1em", textTransform: "uppercase", color: T.credit }}>Set up your ledger</div>
      <h1 style={{ fontSize: 26, fontWeight: 700, color: T.ink, margin: "6px 0 4px", letterSpacing: "-.02em" }}>A few numbers to set your budget</h1>
      <p style={{ fontSize: 14, color: T.sub, marginTop: 0, marginBottom: 22 }}>
        These set your daily calorie target. You can change them anytime.
      </p>

      <Field label="Units">
        <Seg value={units} onChange={setUnits} options={[{ v: "metric", l: "Metric (kg/cm)" }, { v: "imperial", l: "Imperial (lb/ft)" }]} />
      </Field>
      <Field label="Sex (for the calorie formula)">
        <Seg value={sex} onChange={setSex} options={[{ v: "female", l: "Female" }, { v: "male", l: "Male" }]} />
      </Field>
      <Field label="Age">
        <input style={numStyle} inputMode="numeric" value={age} onChange={(e) => setAge(e.target.value)} placeholder="years" />
      </Field>

      <Field label="Height">
        {units === "imperial" ? (
          <div style={{ display: "flex", gap: 10 }}>
            <input style={numStyle} inputMode="numeric" value={ft} onChange={(e) => setFt(e.target.value)} placeholder="ft" />
            <input style={numStyle} inputMode="numeric" value={inch} onChange={(e) => setInch(e.target.value)} placeholder="in" />
          </div>
        ) : (
          <input style={numStyle} inputMode="numeric" value={cm} onChange={(e) => setCm(e.target.value)} placeholder="cm" />
        )}
      </Field>

      <div style={{ display: "flex", gap: 12 }}>
        <div style={{ flex: 1 }}>
          <Field label="Current weight"><input style={numStyle} inputMode="decimal" value={w} onChange={(e) => setW(e.target.value)} placeholder={units === "imperial" ? "lb" : "kg"} /></Field>
        </div>
        <div style={{ flex: 1 }}>
          <Field label="Goal weight"><input style={numStyle} inputMode="decimal" value={goal} onChange={(e) => setGoal(e.target.value)} placeholder={units === "imperial" ? "lb" : "kg"} /></Field>
        </div>
      </div>

      <Field label="Activity level">
        <select style={inputStyle} value={activity} onChange={(e) => setActivity(e.target.value)}>
          {Object.entries(ACTIVITY).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
        </select>
      </Field>
      <Field label="Pace toward your goal" hint="Gentler paces are easier to sustain. Targets never drop below a safe floor.">
        <select style={inputStyle} value={pace} onChange={(e) => setPace(e.target.value)}>
          {Object.entries(PACE).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
        </select>
      </Field>

      <button disabled={!valid} onClick={submit} style={{
        width: "100%", padding: "14px", fontSize: 15, fontWeight: 700, fontFamily: SANS,
        border: "none", borderRadius: 12, cursor: valid ? "pointer" : "not-allowed",
        background: valid ? T.ink : T.line, color: valid ? "#fff" : T.faint, marginTop: 6,
      }}>Calculate my budget</button>
    </div>
  );
}

// ---- add entry forms ------------------------------------------------------
function AddFood({ profile, onAdd, favorites = [], onQuickAdd, onRemoveFav }) {
  const [tab, setTab] = useState("text");
  const [manageFavs, setManageFavs] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [manual, setManual] = useState({ name: "", calories: "", protein: "", carbs: "", fat: "" });
  const fileRef = useRef(null);

  async function runText() {
    if (!text.trim()) return;
    setBusy(true); setErr("");
    try {
      const items = await estimateFoodText(text.trim());
      items.forEach((it) => onAdd({ id: uid(), name: it.name, calories: +it.calories || 0, protein: +it.protein || 0, carbs: +it.carbs || 0, fat: +it.fat || 0 }));
      setText("");
    } catch { setErr("Couldn't estimate that. Try the Manual tab to enter it yourself."); }
    setBusy(false);
  }
  async function runImage(file) {
    setBusy(true); setErr("");
    try {
      const b64 = await new Promise((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(String(r.result).split(",")[1]);
        r.onerror = rej; r.readAsDataURL(file);
      });
      const items = await estimateFoodImage(b64, file.type || "image/jpeg");
      items.forEach((it) => onAdd({ id: uid(), name: it.name, calories: +it.calories || 0, protein: +it.protein || 0, carbs: +it.carbs || 0, fat: +it.fat || 0 }));
    } catch { setErr("Couldn't read that photo. Try a clearer shot or the Manual tab."); }
    setBusy(false);
  }
  function runManual() {
    if (!manual.name || !manual.calories) return;
    onAdd({ id: uid(), name: manual.name, calories: +manual.calories || 0, protein: +manual.protein || 0, carbs: +manual.carbs || 0, fat: +manual.fat || 0 });
    setManual({ name: "", calories: "", protein: "", carbs: "", fat: "" });
  }

  return (
    <div>
      {favorites.length > 0 && (
        <div style={{ marginBottom: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
            <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: ".06em", textTransform: "uppercase", color: T.faint }}>Frequent meals</span>
            <button onClick={() => setManageFavs((m) => !m)} style={{ border: "none", background: "none", cursor: "pointer", fontSize: 12, fontWeight: 600, color: T.sub, padding: 0 }}>
              {manageFavs ? "Done" : "Edit"}
            </button>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {favorites.map((fv) => (
              <button key={fv.id}
                onClick={() => manageFavs ? onRemoveFav(fv.id) : onQuickAdd(fv)}
                title={manageFavs ? "Remove from favorites" : "Add to today"}
                style={{
                  display: "flex", alignItems: "center", gap: 7, padding: "7px 12px", cursor: "pointer",
                  border: `1px solid ${manageFavs ? T.debit : T.line}`, borderRadius: 999, fontFamily: SANS,
                  background: manageFavs ? "#fff" : T.creditSoft, color: manageFavs ? T.debit : "#0a5a4a", fontSize: 13, fontWeight: 600,
                }}>
                {manageFavs ? "×" : "+"}
                <span style={{ maxWidth: 150, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{fv.name}</span>
                <span style={{ fontFamily: MONO, fontVariantNumeric: "tabular-nums", color: manageFavs ? T.debit : T.credit }}>{fmt(fv.calories)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      <div style={{ display: "flex", gap: 6, marginBottom: 14 }}>
        <Pill active={tab === "text"} onClick={() => setTab("text")} color={T.credit}>Describe</Pill>
        <Pill active={tab === "photo"} onClick={() => setTab("photo")} color={T.credit}>Photo</Pill>
        <Pill active={tab === "manual"} onClick={() => setTab("manual")} color={T.credit}>Manual</Pill>
      </div>

      {tab === "text" && (
        <div>
          <textarea style={{ ...inputStyle, minHeight: 64, resize: "vertical", fontFamily: SANS }}
            value={text} onChange={(e) => setText(e.target.value)}
            placeholder="e.g. two scrambled eggs, sourdough toast with butter, a flat white" />
          <button disabled={busy} onClick={runText} style={primaryBtn(busy)}>{busy ? "Estimating…" : "Estimate & add"}</button>
        </div>
      )}

      {tab === "photo" && (
        <div>
          <input ref={fileRef} type="file" accept="image/*" capture="environment" style={{ display: "none" }}
            onChange={(e) => e.target.files[0] && runImage(e.target.files[0])} />
          <button disabled={busy} onClick={() => fileRef.current?.click()} style={{
            width: "100%", padding: "28px 12px", border: `1.5px dashed ${T.line}`, borderRadius: 12,
            background: T.paper, color: T.sub, fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: SANS,
          }}>{busy ? "Reading your plate…" : "📷  Take or choose a food photo"}</button>
          <div style={{ fontSize: 12, color: T.faint, marginTop: 8 }}>Estimates are best-guess from what's visible — edit amounts after if needed.</div>
        </div>
      )}

      {tab === "manual" && (
        <div>
          <input style={{ ...inputStyle, marginBottom: 8 }} value={manual.name} onChange={(e) => setManual({ ...manual, name: e.target.value })} placeholder="Food name" />
          <div style={{ display: "flex", gap: 8 }}>
            {["calories", "protein", "carbs", "fat"].map((k) => (
              <input key={k} style={{ ...numStyle, marginBottom: 8 }} inputMode="numeric" value={manual[k]}
                onChange={(e) => setManual({ ...manual, [k]: e.target.value })} placeholder={k === "calories" ? "kcal" : `${k[0].toUpperCase()}g`} />
            ))}
          </div>
          <button onClick={runManual} style={primaryBtn(false)}>Add entry</button>
        </div>
      )}
      {err && <div style={{ fontSize: 13, color: T.debit, marginTop: 8 }}>{err}</div>}
    </div>
  );
}

function AddExercise({ profile, onAdd }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  async function run() {
    if (!text.trim()) return;
    setBusy(true); setErr("");
    try {
      const items = await estimateExercise(text.trim(), profile.weightKg);
      items.forEach((it) => onAdd({ id: uid(), name: it.name, minutes: +it.minutes || 0, calories: +it.calories || 0 }));
      setText("");
    } catch { setErr("Couldn't estimate that one — try rephrasing."); }
    setBusy(false);
  }
  return (
    <div>
      <textarea style={{ ...inputStyle, minHeight: 56, resize: "vertical", fontFamily: SANS }}
        value={text} onChange={(e) => setText(e.target.value)}
        placeholder="e.g. 40 min run, then 20 min weights" />
      <button disabled={busy} onClick={run} style={{ ...primaryBtn(busy), background: busy ? T.line : T.credit }}>
        {busy ? "Estimating…" : "Estimate & add credit"}
      </button>
      {err && <div style={{ fontSize: 13, color: T.debit, marginTop: 8 }}>{err}</div>}
    </div>
  );
}
const primaryBtn = (busy) => ({
  width: "100%", marginTop: 10, padding: "12px", fontSize: 14, fontWeight: 700, fontFamily: SANS,
  border: "none", borderRadius: 10, cursor: busy ? "wait" : "pointer", color: "#fff",
  background: busy ? T.line : T.ink,
});

function Entry({ left, right, sub, color, onDelete, onSave, saved }) {
  return (
    <div style={{ display: "flex", alignItems: "center", padding: "10px 0", borderBottom: `1px solid ${T.line}` }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 14, fontWeight: 600, color: T.ink, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{left}</div>
        {sub && <div style={{ fontSize: 12, color: T.faint }}>{sub}</div>}
      </div>
      <div style={{ fontFamily: MONO, fontVariantNumeric: "tabular-nums", fontSize: 15, fontWeight: 700, color: color || T.ink, marginRight: 6 }}>{right}</div>
      {onSave && (
        <button onClick={onSave} title={saved ? "Saved to favorites" : "Save as favorite"}
          style={{ border: "none", background: "none", cursor: saved ? "default" : "pointer", color: saved ? T.carbs : T.faint, fontSize: 16, lineHeight: 1, padding: 4 }}>
          {saved ? "★" : "☆"}
        </button>
      )}
      <button onClick={onDelete} title="Remove" style={{ border: "none", background: "none", cursor: "pointer", color: T.faint, fontSize: 18, lineHeight: 1, padding: 4 }}>×</button>
    </div>
  );
}

// ---- dashboard ------------------------------------------------------------
function Dashboard({ profile, onEditProfile }) {
  const [dateK, setDateK] = useState(todayKey());
  const [log, setLog] = useState({ foods: [], exercises: [] });
  const [loaded, setLoaded] = useState(false);
  const [favorites, setFavorites] = useState([]);

  useEffect(() => {
    sGet("favorites").then((v) => { if (v) setFavorites(JSON.parse(v)); });
  }, []);

  const persistFavs = useCallback((next) => { setFavorites(next); sSet("favorites", JSON.stringify(next)); }, []);
  const saveFavorite = (f) => {
    if (favorites.some((x) => x.name.toLowerCase() === (f.name || "").toLowerCase())) return;
    persistFavs([...favorites, { id: uid(), name: f.name, calories: f.calories, protein: f.protein, carbs: f.carbs, fat: f.fat }]);
  };
  const removeFavorite = (id) => persistFavs(favorites.filter((x) => x.id !== id));
  const isFav = (f) => favorites.some((x) => x.name.toLowerCase() === (f.name || "").toLowerCase());

  useEffect(() => {
    let live = true;
    setLoaded(false);
    sGet(`log:${dateK}`).then((v) => {
      if (!live) return;
      setLog(v ? JSON.parse(v) : { foods: [], exercises: [] });
      setLoaded(true);
    });
    return () => { live = false; };
  }, [dateK]);

  const persist = useCallback((next) => { setLog(next); sSet(`log:${dateK}`, JSON.stringify(next)); }, [dateK]);
  const addFood = (f) => persist({ ...log, foods: [...log.foods, f] });
  const quickAddFood = (fv) => persist({ ...log, foods: [...log.foods, { id: uid(), name: fv.name, calories: fv.calories, protein: fv.protein, carbs: fv.carbs, fat: fv.fat }] });
  const addEx = (e) => persist({ ...log, exercises: [...log.exercises, e] });
  const delFood = (id) => persist({ ...log, foods: log.foods.filter((x) => x.id !== id) });
  const delEx = (id) => persist({ ...log, exercises: log.exercises.filter((x) => x.id !== id) });

  const food = log.foods.reduce((s, f) => s + (f.calories || 0), 0);
  const burned = log.exercises.reduce((s, e) => s + (e.calories || 0), 0);
  const protein = log.foods.reduce((s, f) => s + (f.protein || 0), 0);
  const carbs = log.foods.reduce((s, f) => s + (f.carbs || 0), 0);
  const fat = log.foods.reduce((s, f) => s + (f.fat || 0), 0);
  const targets = macroTargets(profile.budget, profile.split);

  return (
    <div style={{ maxWidth: 920, margin: "0 auto" }}>
      {/* header */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button onClick={() => setDateK(shiftDate(dateK, -1))} style={navBtn}>‹</button>
          <div style={{ minWidth: 120, textAlign: "center" }}>
            <div style={{ fontSize: 17, fontWeight: 700, color: T.ink }}>{prettyDate(dateK)}</div>
            <div style={{ fontSize: 12, color: T.faint, fontFamily: MONO }}>{dateK}</div>
          </div>
          <button onClick={() => setDateK(shiftDate(dateK, 1))} disabled={dateK >= todayKey()} style={{ ...navBtn, opacity: dateK >= todayKey() ? 0.3 : 1 }}>›</button>
        </div>
        <button onClick={onEditProfile} style={{ ...navBtn, width: "auto", padding: "8px 14px", fontSize: 13, fontWeight: 600, color: T.sub }}>
          {fmt(profile.weightKg)}{profile.units === "imperial" ? "" : "kg"} → {fmt(profile.goalKg)} · Edit
        </button>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr", gap: 16 }}>
        {/* hero ledger */}
        <Card>
          <div style={{ fontSize: 12, fontWeight: 700, letterSpacing: ".08em", textTransform: "uppercase", color: T.sub, marginBottom: 4 }}>Daily calorie budget</div>
          <BudgetArc budget={profile.budget} food={food} exercise={burned} />
          <div style={{ display: "flex", marginTop: 8, borderTop: `1px solid ${T.line}`, paddingTop: 14 }}>
            <LedgerRow label="Budget" value={profile.budget} />
            <div style={{ color: T.faint, alignSelf: "center", fontFamily: MONO, fontWeight: 700 }}>−</div>
            <LedgerRow label="Food" value={food} color={T.debit} />
            <div style={{ color: T.faint, alignSelf: "center", fontFamily: MONO, fontWeight: 700 }}>+</div>
            <LedgerRow label="Exercise" value={burned} color={T.credit} sign="" />
            <div style={{ color: T.faint, alignSelf: "center", fontFamily: MONO, fontWeight: 700 }}>=</div>
            <LedgerRow label="Remaining" value={profile.budget - food + burned} color={profile.budget - food + burned < 0 ? T.debit : T.credit} />
          </div>
        </Card>

        {/* macros */}
        <Card>
          <div style={{ fontSize: 12, fontWeight: 700, letterSpacing: ".08em", textTransform: "uppercase", color: T.sub, marginBottom: 14 }}>Macronutrients today</div>
          <MacroDonut protein={protein} carbs={carbs} fat={fat} targets={targets} />
        </Card>

        {/* inputs side by side on wide screens */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 16 }}>
          <Card>
            <div style={{ fontSize: 13, fontWeight: 700, color: T.ink, marginBottom: 12 }}>Log food <span style={{ color: T.debit, fontWeight: 500 }}>· debit</span></div>
            <AddFood profile={profile} onAdd={addFood} favorites={favorites} onQuickAdd={quickAddFood} onRemoveFav={removeFavorite} />
            <div style={{ marginTop: 14 }}>
              {log.foods.length === 0 && loaded && <Empty text="No food logged yet. Describe a meal, snap a photo, or add it by hand." />}
              {log.foods.map((f) => (
                <Entry key={f.id} left={f.name} right={`${fmt(f.calories)}`}
                  sub={`P ${fmt(f.protein)} · C ${fmt(f.carbs)} · F ${fmt(f.fat)} g`}
                  color={T.debit} onDelete={() => delFood(f.id)}
                  onSave={() => saveFavorite(f)} saved={isFav(f)} />
              ))}
            </div>
          </Card>

          <Card>
            <div style={{ fontSize: 13, fontWeight: 700, color: T.ink, marginBottom: 12 }}>Log exercise <span style={{ color: T.credit, fontWeight: 500 }}>· credit</span></div>
            <AddExercise profile={profile} onAdd={addEx} />
            <div style={{ marginTop: 14 }}>
              {log.exercises.length === 0 && loaded && <Empty text="No workouts yet. Anything you log here adds back to today's budget." />}
              {log.exercises.map((e) => (
                <Entry key={e.id} left={e.name} right={`+${fmt(e.calories)}`}
                  sub={e.minutes ? `${fmt(e.minutes)} min` : null} color={T.credit} onDelete={() => delEx(e.id)} />
              ))}
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
const navBtn = { width: 38, height: 38, borderRadius: 10, border: `1px solid ${T.line}`, background: T.card, color: T.ink, fontSize: 18, cursor: "pointer", fontFamily: SANS };
function Empty({ text }) {
  return <div style={{ fontSize: 13, color: T.faint, textAlign: "center", padding: "14px 8px", lineHeight: 1.5 }}>{text}</div>;
}

// ---- root -----------------------------------------------------------------
export default function App() {
  const [profile, setProfile] = useState(null);
  const [booted, setBooted] = useState(false);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    sGet("profile").then((v) => { if (v) setProfile(JSON.parse(v)); setBooted(true); });
  }, []);

  function saveProfile(p) { setProfile(p); sSet("profile", JSON.stringify(p)); setEditing(false); }

  if (!booted) return <div style={{ minHeight: "100vh", background: T.paper }} />;

  const showOnboarding = !profile || editing;

  return (
    <div style={{ minHeight: "100vh", background: T.paper, fontFamily: SANS, color: T.ink }}>
      <div style={{ maxWidth: 960, margin: "0 auto", padding: "24px 16px 64px" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 24 }}>
          <div style={{ fontSize: 18, fontWeight: 800, letterSpacing: "-.02em", color: T.ink }}>
            Calorie<span style={{ color: T.credit }}>Ledger</span>
          </div>
          {profile && editing && <button onClick={() => setEditing(false)} style={{ ...navBtn, width: "auto", padding: "8px 14px", fontSize: 13, fontWeight: 600, color: T.sub }}>Cancel</button>}
        </div>

        {showOnboarding ? (
          <Onboarding initial={profile} onDone={saveProfile} />
        ) : (
          <>
            {profile.floored && (
              <div style={{ maxWidth: 920, margin: "0 auto 16px", background: T.creditSoft, border: `1px solid ${T.credit}33`, color: "#0a5a4a", borderRadius: 12, padding: "10px 14px", fontSize: 13 }}>
                Your target was set to a safe minimum of <b>{fmt(profile.budget)} kcal</b>. Very low intakes are hard to sustain and best done with a clinician's guidance.
              </div>
            )}
            <Dashboard profile={profile} onEditProfile={() => setEditing(true)} />
          </>
        )}
      </div>
    </div>
  );
}