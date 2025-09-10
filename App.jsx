import React, { useEffect, useMemo, useRef, useState } from "react";
import { Area, AreaChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Play, Pause, RotateCcw, Info, Coins, Shield, ShieldCheck, Home, Plane, Target, TrendingUp, Users, AlertTriangle, Hourglass, Baby, FileText } from "lucide-react";
import jsPDF from "jspdf";

/**
 * ClearFinCare · Finanční svoboda — online hra (v1.6, full)
 * Funkce: brand, PDF report za e-mail (lead modal), CZ čistá mzda (zjednodušeně),
 * detailní hypotéka (fixace/refixace/mimořádné splátky), rodinné milníky, investice a pojistky.
 */

// ------------------------------ Pomocné funkce ------------------------------
const BRAND = { yellow: "#FFD400", black: "#000000" };

function czk(x) {
  return (x ?? 0).toLocaleString("cs-CZ", { style: "currency", currency: "CZK", maximumFractionDigits: 0 });
}
function clamp(n, a, b) { return Math.min(Math.max(n, a), b); }

// Seedovatelný RNG (Mulberry32)
function mulberry32(seed) {
  let t = seed >>> 0;
  return function () {
    t += 0x6D2B79F5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

// Normální rozdělení (Box–Muller)
function normalRandom(rng) {
  let u = 0, v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

// Anuitní splátka
function annuityPayment(principal, annualRatePct, years) {
  if (principal <= 0 || years <= 0) return 0;
  const r = (annualRatePct / 100) / 12;
  const n = years * 12;
  if (r === 0) return principal / n;
  return principal * (r / (1 - Math.pow(1 + r, -n)));
}

// ------------------------------ CZ čistá mzda (zjednodušeně) ------------------------------
/**
 * Vrací objekt { net, tax, social, health, taxBeforeCredits, credits, bonus }.
 * Dětské slevy (měsíčně): 1. dítě 1 267 Kč, 2. dítě 1 860 Kč, 3.+ 2 320 Kč.
 * Sleva poplatníka: 2 570 Kč/měs. Pojistné: soc 6.5 %, zdr 4.5 %. Daň 15 % (+23 % nad limitem).
 */
function computeNetWageCZ({ gross, children = 0, applyHigherRate = false, higherRateThreshold = Infinity }) {
  const social = gross * 0.065;
  const health = gross * 0.045;
  const taxBase = Math.max(0, gross);
  const base15 = Math.min(taxBase, higherRateThreshold);
  const over = Math.max(0, taxBase - higherRateThreshold);
  const taxBefore = base15 * 0.15 + (applyHigherRate ? over * 0.23 : 0);
  let credits = 2570;
  if (children >= 1) credits += 1267;
  if (children >= 2) credits += 1860;
  if (children >= 3) credits += 2320 * (children - 2);
  const taxAfter = Math.max(0, taxBefore - credits);
  const bonus = Math.max(0, credits - taxBefore);
  const net = Math.max(0, gross - social - health - taxAfter + bonus);
  return { net, tax: taxAfter, social, health, taxBeforeCredits: taxBefore, credits, bonus };
}

// ------------------------------ Výchozí nastavení ------------------------------
const DEFAULTS = {
  startAge: 28,
  horizonYears: 30,
  inflation: 0.025,
  grossMonthly: 60000,
  childrenStart: 0,
  expensesMonthly: 30000,
  perChildMonthlyCost: 5000,
  emergencyFund: 120000,
  contributionMonthly: 8000,
  equityAlloc: 70,
  bondAlloc: 25,
  mmAlloc: 5,
  homePrice: 6000000,
  homeDownPct: 20,
  mortgageYears: 30,
  mortgageFixYears: 5,
  mortgageRateStart: 5.0,
  refixStrategy: "manual", // "manual" | "market"
  refixRateManual: 5.5,
  refixDrift: 0.1,
  refixVol: 0.8,
  extraPaymentAnnual: 0,
  worldTripCost: 200000,
  fiRule: 25,
  applyHigherRate: false,
  higherRateThreshold: 999999999,
};

const FUND_MODELS = {
  equity: { mean: 0.07, stdev: 0.15 },
  bond: { mean: 0.035, stdev: 0.05 },
  mm: { mean: 0.02, stdev: 0.01 },
};

// Pojistné sazby (didakticky)
function lifeRatePerMil(age) { return 600 + Math.max(0, age - 30) * 20; }
function disabilityRatePerMil(age) { return 900 + Math.max(0, age - 30) * 35; }
function tnuRatePerMil(age) { return 350 + Math.max(0, age - 30) * 10; }
function propertyRatePct() { return 0.0012; }

// Rizika
function deathProb(age) { return clamp(0.0008 + (age - 30) * 0.00015, 0, 0.02); }
function disabilityProb(age) { return clamp(0.002 + (age - 30) * 0.0004, 0, 0.06); }
function tnuProb(age) { return clamp(0.01 + (age - 30) * 0.001, 0, 0.15); }

// Tržní režimy
const MARKET_EVENTS = {
  crash: { p: 0.08, equityShock: () => -0.25 - Math.random() * 0.2, bondShock: () => -0.05 - Math.random() * 0.05 },
  boom: { p: 0.08, equityShock: () => 0.20 + Math.random() * 0.15, bondShock: () => 0.01 + Math.random() * 0.03 },
};

// Rodinné milníky
function drawFamilyEvent(nextAge, rng, haveKids) {
  const events = [];
  if (nextAge === 31 && haveKids < 1 && rng() < 0.6) events.push({ type: "child", monthlyExtra: 5000, text: "První dítě – výdaje +5 000 Kč/měs." });
  if (nextAge === 34 && haveKids < 2 && rng() < 0.4) events.push({ type: "child", monthlyExtra: 4500, text: "Druhé dítě – výdaje +4 500 Kč/měs." });
  if (nextAge === 37 && haveKids < 3 && rng() < 0.25) events.push({ type: "child", monthlyExtra: 4000, text: "Třetí dítě – výdaje +4 000 Kč/měs." });
  return events;
}

// ------------------------------ Lead modal ------------------------------
function LeadModal({ lead, error, onChange, onClose, onSubmit }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="w-full max-w-md bg-white rounded-2xl shadow-xl border">
        <div className="px-4 py-3" style={{ background: BRAND.black, color: BRAND.yellow }}>
          <h3 className="font-semibold">Získat PDF report</h3>
          <p className="text-xs opacity-80">Vyplňte prosím kontaktní údaje. Report se poté stáhne.</p>
        </div>
        <div className="p-4 space-y-3">
          {error && <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded p-2">{error}</div>}
          <label className="text-sm block">
            <span className="text-gray-700">Jméno a příjmení</span>
            <input className="mt-1 w-full border rounded px-2 py-2" value={lead.name} onChange={e=>onChange({ ...lead, name: e.target.value })} />
          </label>
          <label className="text-sm block">
            <span className="text-gray-700">E-mail</span>
            <input className="mt-1 w-full border rounded px-2 py-2" value={lead.email} onChange={e=>onChange({ ...lead, email: e.target.value })} />
          </label>
          <label className="text-sm block">
            <span className="text-gray-700">Telefon (volitelné)</span>
            <input className="mt-1 w-full border rounded px-2 py-2" value={lead.phone} onChange={e=>onChange({ ...lead, phone: e.target.value })} />
          </label>
          <label className="flex items-start gap-2 text-xs text-gray-600">
            <input type="checkbox" checked={lead.consent} onChange={e=>onChange({ ...lead, consent: e.target.checked })} />
            <span>Souhlasím se zpracováním údajů pro zaslání výsledků hry a nabídku konzultace. Správce: ClearFinCare.</span>
          </label>
          <div className="flex gap-2 pt-2">
            <button className="px-3 py-2 rounded font-semibold" style={{ background: BRAND.black, color: BRAND.yellow }} onClick={onSubmit}>Získat PDF</button>
            <button className="ml-auto px-3 py-2 rounded border" onClick={onClose}>Zavřít</button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ------------------------------ Hlavní komponenta ------------------------------
export default function FinancialFreedomGame() {
  // Lead modal
  const [leadOpen, setLeadOpen] = useState(false);
  const [lead, setLead] = useState({ name: "", email: "", phone: "", consent: false });
  const [leadError, setLeadError] = useState("");

  // Auto-play
  const [autoPlay, setAutoPlay] = useState(false);

  // Config & stav
  const [seed, setSeed] = useState(12345);
  const [rng, setRng] = useState(() => mulberry32(12345));
  const [config, setConfig] = useState({ ...DEFAULTS });
  const [alloc, setAlloc] = useState({ equity: DEFAULTS.equityAlloc, bond: DEFAULTS.bondAlloc, mm: DEFAULTS.mmAlloc });

  const [ins, setIns] = useState({
    life: { active: true, sum: 2500000 },
    disability: { active: true, sum: 2000000 },
    tnu: { active: true, sum: 1000000 },
    property: { active: true },
    autoTuneOnKids: true,
  });

  const [goals, setGoals] = useState({ home: true, trip: true, fi: true });

  const [year, setYear] = useState(0);
  const [age, setAge] = useState(DEFAULTS.startAge);
  const [childrenCount, setChildrenCount] = useState(DEFAULTS.childrenStart);

  const [gross, setGross] = useState(DEFAULTS.grossMonthly);
  const [expenses, setExpenses] = useState(DEFAULTS.expensesMonthly);

  const netNow = useMemo(() => computeNetWageCZ({ gross, children: childrenCount, applyHigherRate: config.applyHigherRate, higherRateThreshold: config.higherRateThreshold }).net, [gross, childrenCount, config.applyHigherRate, config.higherRateThreshold]);
  const [salaryNet, setSalaryNet] = useState(netNow);

  const [mortgage, setMortgage] = useState({ principal: 0, paymentMonthly: 0, yearsLeft: 0, active: false, rate: config.mortgageRateStart, fixLeft: 0 });
  const [hasHome, setHasHome] = useState(false);

  const [port, setPort] = useState({ equity: 0, bond: 0, mm: DEFAULTS.emergencyFund });

  const [log, setLog] = useState([]);
  const [timeline, setTimeline] = useState([]);
  const [ended, setEnded] = useState(false);
  const [endSummary, setEndSummary] = useState(null);

  const timerRef = useRef(null);

  useEffect(() => {
    if (autoPlay && !ended) timerRef.current = setInterval(() => stepOneYear(), 500);
    else clearInterval(timerRef.current);
    return () => clearInterval(timerRef.current);
  }, [autoPlay, ended]);

  useEffect(() => {
    const res = computeNetWageCZ({ gross, children: childrenCount, applyHigherRate: config.applyHigherRate, higherRateThreshold: config.higherRateThreshold });
    setSalaryNet(res.net);
  }, [gross, childrenCount, config.applyHigherRate, config.higherRateThreshold]);

  const insurancePremiumYear = useMemo(() => {
    const a = age; let sum = 0;
    if (ins.life.active && ins.life.sum > 0) sum += (ins.life.sum / 1_000_000) * lifeRatePerMil(a);
    if (ins.disability.active && ins.disability.sum > 0) sum += (ins.disability.sum / 1_000_000) * disabilityRatePerMil(a);
    if (ins.tnu.active && ins.tnu.sum > 0) sum += (ins.tnu.sum / 1_000_000) * tnuRatePerMil(a);
    if (ins.property.active && hasHome) sum += config.homePrice * propertyRatePct();
    return Math.round(sum);
  }, [ins, age, hasHome, config.homePrice]);

  const homeDeadlineAge = 39;
  const tripAge = 48;
  const fiAge = 60;

  function addLog(msg) {
    setLog((l) => [{ year: year + 1, age: age + 1, msg }, ...l].slice(0, 400));
  }

  function pushSnapshot(extra = {}) {
    const totalInv = port.equity + port.bond + port.mm;
    const netWorth = totalInv + (hasHome ? config.homePrice : 0) - (mortgage.active ? mortgage.principal : 0);
    setTimeline((t) => [
      ...t,
      { year, age, children: childrenCount, gross: Math.round(gross), net: Math.round(salaryNet), expenses: Math.round(expenses), equity: Math.round(port.equity), bond: Math.round(port.bond), mm: Math.round(port.mm), total: Math.round(totalInv), netWorth: Math.round(netWorth), note: extra.note || "" },
    ]);
  }

  function resetAll(newSeed = seed) {
    setRng(() => mulberry32(newSeed));
    setYear(0); setAge(config.startAge); setChildrenCount(config.childrenStart);
    setGross(config.grossMonthly); setExpenses(config.expensesMonthly);
    setMortgage({ principal: 0, paymentMonthly: 0, yearsLeft: 0, active: false, rate: config.mortgageRateStart, fixLeft: 0 });
    setHasHome(false); setPort({ equity: 0, bond: 0, mm: config.emergencyFund });
    setLog([]); setTimeline([]); setEnded(false); setEndSummary(null);
  }

  function stepOneYear() {
    if (ended) return;
    const nextYear = year + 1; const nextAge = age + 1;

    const salaryGrowth = 0.02 + clamp(normalRandom(rng) * 0.01, -0.01, 0.03);
    const newGross = Math.max(0, gross * (1 + salaryGrowth));
    const newExpenses = Math.max(0, expenses * (1 + config.inflation));

    let kids = childrenCount; let extraChildCosts = 0;
    const famEvents = drawFamilyEvent(nextAge, rng, kids);
    famEvents.forEach(ev => { if (ev.type === "child") { kids += 1; extraChildCosts += ev.monthlyExtra * 12; if (ins.autoTuneOnKids) { const lifeTarget = Math.round(Math.max(ins.life.sum, salaryNet * 36 + (mortgage.active ? mortgage.principal : 0)) / 100000) * 100000; const disTarget = Math.round(Math.max(ins.disability.sum, salaryNet * 24) / 100000) * 100000; setIns(prev => ({ ...prev, life: { ...prev.life, sum: lifeTarget }, disability: { ...prev.disability, sum: disTarget } })); addLog(`Narození dítěte: navýšeno krytí Život ${czk(lifeTarget)} a Invalidita ${czk(disTarget)}.`); } addLog(ev.text); } });

    const eq_r = FUND_MODELS.equity.mean + FUND_MODELS.equity.stdev * normalRandom(rng);
    const bo_r = FUND_MODELS.bond.mean + FUND_MODELS.bond.stdev * normalRandom(rng);
    const mm_r = FUND_MODELS.mm.mean + FUND_MODELS.mm.stdev * normalRandom(rng);

    let equityReturn = eq_r; let bondReturn = bo_r; let eventsNote = [];
    if (Math.random() < MARKET_EVENTS.crash.p) { const sE = MARKET_EVENTS.crash.equityShock(); const sB = MARKET_EVENTS.crash.bondShock(); equityReturn += sE; bondReturn += sB; addLog(`Tržní krach: akcie ${Math.round(sE*100)} %, dluhopisy ${Math.round(sB*100)} %`); }
    else if (Math.random() < MARKET_EVENTS.boom.p) { const sE = MARKET_EVENTS.boom.equityShock(); const sB = MARKET_EVENTS.boom.bondShock(); equityReturn += sE; bondReturn += sB; addLog(`Tržní boom: akcie +${Math.round(sE*100)} %, dluhopisy +${Math.round(sB*100)} %`); }

    let died = false, disabled = false; let insurancePayout = 0;
    if (Math.random() < deathProb(nextAge)) { died = true; if (ins.life.active) insurancePayout += ins.life.sum; addLog(`Úmrtí – vyplaceno ${czk(ins.life.sum)}.`); }
    if (!died && Math.random() < disabilityProb(nextAge)) { disabled = true; if (ins.disability.active) insurancePayout += ins.disability.sum; addLog(`Invalidita – vyplaceno ${czk(ins.disability.sum)}.`); }
    if (!died && Math.random() < tnuProb(nextAge)) { const severity = clamp(0.1 + Math.abs(normalRandom(rng)) * 0.25, 0, 1); const pay = ins.tnu.active ? ins.tnu.sum * severity : 0; insurancePayout += pay; addLog(`Trvalé následky úrazu: ${Math.round(severity*100)} % – vyplaceno ${czk(pay)}.`); }

    const netRes = computeNetWageCZ({ gross: newGross, children: kids, applyHigherRate: config.applyHigherRate, higherRateThreshold: config.higherRateThreshold });
    const newNet = netRes.net;

    let mort = { ...mortgage }; let mortgageCostY = 0;
    if (mort.active) {
      const r = (mort.rate / 100) / 12; let principal = mort.principal;
      for (let i = 0; i < 12; i++) { const interest = principal * r; const principalPay = mort.paymentMonthly - interest; principal = Math.max(0, principal - principalPay); mortgageCostY += mort.paymentMonthly; }
      mort.principal = principal; mort.yearsLeft = Math.max(0, mort.yearsLeft - 1); mort.fixLeft = Math.max(0, mort.fixLeft - 1);
      const minReserve = Math.max(3 * newExpenses, 3 * (newNet - newExpenses));
      let extra = config.extraPaymentAnnual; if (extra > 0 && port.mm > minReserve + extra) { const pay = Math.min(extra, mort.principal); mort.principal -= pay; setPort(p => ({ ...p, mm: p.mm - pay })); addLog(`Mimořádná splátka hypotéky ${czk(pay)}.`); }
      if (mort.fixLeft === 0 && mort.active) { let newRate = mort.rate; if (config.refixStrategy === "manual") newRate = config.refixRateManual; else newRate = clamp(mort.rate + config.refixDrift + normalRandom(rng) * config.refixVol, 1.0, 12.0); mort.rate = newRate; mort.fixLeft = config.mortgageFixYears; mort.paymentMonthly = annuityPayment(mort.principal, mort.rate, mort.yearsLeft); addLog(`Refixace hypotéky: nová sazba ${mort.rate.toFixed(2)} %.`); }
      mort.active = mort.principal > 0 && mort.yearsLeft > 0;
    }

    if (goals.home && !hasHome && nextAge <= homeDeadlineAge) {
      const down = (config.homeDownPct / 100) * config.homePrice;
      const canBuy = (port.mm + Math.max(0, newNet * 12 - newExpenses * 12 - insurancePremiumYear)) >= down;
      if (canBuy) {
        let need = down; let mm = port.mm; const fromMM = Math.min(mm, need); mm -= fromMM; need -= fromMM;
        let freeCashTemp = Math.max(0, newNet * 12 - newExpenses * 12 - insurancePremiumYear); const fromCash = Math.min(freeCashTemp, need); freeCashTemp -= fromCash; need -= fromCash;
        const principal = config.homePrice - down; const rate = config.mortgageRateStart; const pay = annuityPayment(principal, rate, config.mortgageYears);
        mort = { principal, paymentMonthly: pay, yearsLeft: config.mortgageYears, active: true, rate, fixLeft: config.mortgageFixYears };
        setHasHome(true); setPort(p => ({ ...p, mm })); addLog(`Pořízeno vlastní bydlení za ${czk(config.homePrice)} (akontace ${config.homeDownPct} %).`);
      } else if (nextAge === homeDeadlineAge) { addLog(`Nestihnuto: vlastní bydlení do ${homeDeadlineAge} let.`); }
    }

    if (goals.trip && nextAge === tripAge) {
      let cost = config.worldTripCost; let mm = port.mm; let takenMM = Math.min(mm, cost); mm -= takenMM; cost -= takenMM;
      let freeCashTemp = Math.max(0, newNet * 12 - newExpenses * 12 - mortgageCostY - insurancePremiumYear - extraChildCosts);
      const fromCash = Math.min(freeCashTemp, cost); freeCashTemp -= fromCash; cost -= fromCash;
      if (cost <= 0) { setPort(p => ({ ...p, mm })); addLog(`Cesta kolem světa uhrazena (${czk(config.worldTripCost)}).`); }
      else { addLog(`Cesta kolem světa NEPROVEDENA – chyběly prostředky.`); }
    }

    if (hasHome) {
      if (Math.random() < 0.1) {
        const loss = 30000 + Math.floor(Math.random() * 90000);
        if (ins.property.active) { const deductible = Math.floor(loss * 0.1); eventsNote.push(`Škoda na majetku ${czk(loss)} – spoluúčast ${czk(deductible)}`); extraChildCosts += deductible; }
        else { eventsNote.push(`Škoda na majetku ${czk(loss)} – bez pojištění (hradíte celé)`); extraChildCosts += loss; }
      }
    }

    const premiumYear = insurancePremiumYear;
    const totalCostsY = newExpenses * 12 + mortgageCostY + premiumYear + extraChildCosts - insurancePayout;
    let freeCash = newNet * 12 - totalCostsY;

    const wE = alloc.equity / 100, wB = alloc.bond / 100, wM = alloc.mm / 100;
    let mmTemp = port.mm + Math.max(0, freeCash); if (freeCash < 0) { const need = Math.min(mmTemp, -freeCash); mmTemp -= need; freeCash += need; }

    const contribY = config.contributionMonthly * 12; let cEq = 0, cBo = 0, cMM = 0;
    if (freeCash >= contribY) { cEq = contribY * wE; cBo = contribY * wB; cMM = contribY * wM; freeCash -= contribY; }
    else if (freeCash > 0) { cEq = freeCash * wE; cBo = freeCash * wB; cMM = freeCash * wM; freeCash = 0; }

    const eqNew = (port.equity * (1 + equityReturn)) + cEq * (1 + equityReturn * 0.5);
    const boNew = (port.bond * (1 + bondReturn)) + cBo * (1 + bondReturn * 0.5);
    const mmNew = (mmTemp * (1 + mm_r)) + cMM * (1 + mm_r * 0.5);

    setPort({ equity: Math.max(0, eqNew), bond: Math.max(0, boNew), mm: Math.max(0, mmNew) });
    setMortgage(mort);

    const totalInv = eqNew + boNew + mmNew;
    const annualExp = newExpenses * 12 + (mort.active ? mort.paymentMonthly * 12 : 0) + premiumYear;
    const fiTarget = annualExp * config.fiRule; const fiReached = totalInv >= fiTarget && goals.fi && nextAge <= fiAge; if (fiReached) addLog(`Finanční nezávislost dosažena (cíl ${czk(Math.round(fiTarget))}).`);

    pushSnapshot({ note: eventsNote.join(" | ") });

    setYear(nextYear); setAge(nextAge); setChildrenCount(kids); setGross(newGross); setExpenses(newExpenses); setSalaryNet(newNet);

    const lastYear = nextYear >= config.horizonYears;
    if (died || lastYear) {
      setAutoPlay(false);
      const netWorth = totalInv + (hasHome ? config.homePrice : 0) - (mortgage.active ? mort.principal : 0);
      const homeDone = hasHome; const tripDone = goals.trip ? timeline.some(s => s.note?.includes("Cesta kolem světa")) : false;
      const fiDone = fiReached || timeline.some(s => (s.note || "").includes("Finanční nezávislost dosažena"));
      const score = (homeDone ? 1 : 0) + (tripDone ? 1 : 0) + (fiDone ? 2 : 0) + (died ? -1 : 0);
      const summary = { endReason: died ? "Úmrtí – hra ukončena" : "Konec horizontu", age: nextAge, totalInvestments: Math.round(totalInv), netWorth: Math.round(netWorth), homeDone, tripDone, fiDone, score };
      setEndSummary(summary); setEnded(true);
    }
  }

  // ------------------------------ PDF REPORT (gated) ------------------------------
  async function submitLeadIfEndpoint() {
    try {
      const url = import.meta.env.VITE_LEADS_ENDPOINT;
      if (!url) return;
      await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ source: "financni-svoboda", ...lead }) });
    } catch (e) { /* ignore errors in demo */ }
  }

  function buildPDF() {
    if (!endSummary) return;
    const doc = new jsPDF({ unit: "pt", format: "a4" });
    const margin = 48;
    doc.setFillColor(0, 0, 0); doc.rect(0, 0, doc.internal.pageSize.getWidth(), 70, "F");
    doc.setTextColor(BRAND.yellow); doc.setFontSize(20); doc.text("ClearFinCare — Finanční svoboda: Report", margin, 44);
    doc.setTextColor(0, 0, 0); doc.setFontSize(14); doc.text("Shrnutí", margin, 110);
    doc.setFontSize(11);
    const s = endSummary;
    const lines = [
      `Věk na konci: ${s.age} let`,
      `Investice celkem: ${czk(s.totalInvestments)}`,
      `Čisté bohatství: ${czk(s.netWorth)}`,
      `Bydlení do 39: ${s.homeDone ? "splněno" : "nesplněno"}`,
      `Cesta v 48: ${s.tripDone ? "splněno" : "nesplněno"}`,
      `FI do 60: ${s.fiDone ? "splněno" : "nesplněno"}`,
      `Skóre: ${s.score}`,
    ];
    lines.forEach((t, i) => doc.text(t, margin, 130 + i * 16));
    doc.setFontSize(9); doc.setTextColor(120);
    doc.text("Tento report je didaktická pomůcka, nikoli osobní doporučení.", margin, 780);
    doc.save("financni_svoboda_report.pdf");
  }

  function exportPDF() {
    const stored = localStorage.getItem("fs_lead_contact");
    if (!stored) { setLeadOpen(true); return; }
    buildPDF();
  }

  // ------------------------------ Uložení / načtení / CSV ------------------------------
  function saveGame() {
    const state = { seed, config, alloc, ins, goals, year, age, childrenCount, gross, salaryNet, expenses, mortgage, hasHome, port, log, timeline, ended, endSummary };
    localStorage.setItem("fs_game_state_cf", JSON.stringify(state)); addLog("Uloženo.");
  }
  function loadGame() {
    const raw = localStorage.getItem("fs_game_state_cf"); if (!raw) return; try {
      const s = JSON.parse(raw);
      setSeed(s.seed); setRng(() => mulberry32(s.seed || 12345)); setConfig(s.config); setAlloc(s.alloc); setIns(s.ins); setGoals(s.goals);
      setYear(s.year); setAge(s.age); setChildrenCount(s.childrenCount); setGross(s.gross); setSalaryNet(s.salaryNet); setExpenses(s.expenses);
      setMortgage(s.mortgage); setHasHome(s.hasHome); setPort(s.port); setLog(s.log || []); setTimeline(s.timeline || []); setEnded(!!s.ended); setEndSummary(s.endSummary || null); addLog("Načteno ze save.");
    } catch { addLog("Chyba při načtení uložené hry."); }
  }
  function exportCSV() {
    const headers = ["Rok","Věk","Děti","Hrubá_mzda","Čistá_mzda","Výdaje","Akcie","Dluhopisy","Peněžní_trh","Investice_celkem","Čisté_bohatství","Poznámka"];
    const rows = timeline.map(t => [t.year, t.age, t.children, t.gross, t.net, t.expenses, t.equity, t.bond, t.mm, t.total, t.netWorth, (t.note||"").replace(/\\n/g, " ")]);
    const csv = [headers.join(";"), ...rows.map(r => r.join(";"))].join("\\n");
    const blob = new Blob(["\\ufeff" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob); const a = document.createElement("a"); a.href = url; a.download = "financni_svoboda_vystup.csv"; a.click(); URL.revokeObjectURL(url);
  }

  // ------------------------------ UI ------------------------------
  return (
    <div className="min-h-screen bg-gray-50 text-gray-900">
      {leadOpen && (
        <LeadModal
          lead={lead}
          error={leadError}
          onChange={setLead}
          onClose={() => setLeadOpen(false)}
          onSubmit={async () => {
            const emailOk = /.+@.+\\..+/.test(lead.email.trim());
            if (!lead.name.trim()) return setLeadError("Zadejte jméno.");
            if (!emailOk) return setLeadError("Zadejte platný e-mail.");
            if (!lead.consent) return setLeadError("Potvrďte souhlas.");
            setLeadError("");
            localStorage.setItem("fs_lead_contact", JSON.stringify(lead));
            await submitLeadIfEndpoint();
            setLeadOpen(false);
            exportPDF();
          }}
        />
      )}

      <header className="sticky top-0 z-10 border-b border-black/10" style={{ background: BRAND.black }}>
        <div className="max-w-7xl mx-auto px-4 py-3 flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg" style={{ background: BRAND.yellow }} />
          <h1 className="text-xl font-bold" style={{ color: BRAND.yellow }}>ClearFinCare · Finanční svoboda — hra</h1>
          <span className="ml-auto text-xs" style={{ color: BRAND.yellow }}>v1.6</span>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 py-6 grid grid-cols-1 lg:grid-cols-3 gap-6">
        <section className="lg:col-span-1 space-y-6">
          <Panel title="Základní nastavení" icon={<Info className="w-4 h-4"/>}>
            <div className="grid grid-cols-2 gap-3">
              <NumberInput label="Startovní věk" value={config.startAge} onChange={(v)=>setConfig({...config,startAge:v})} min={20} max={50} />
              <NumberInput label="Horizont (let)" value={config.horizonYears} onChange={(v)=>setConfig({...config,horizonYears:v})} min={10} max={50} />
              <MoneyInput label="Hrubá mzda / měs." value={gross} onChange={(v)=>setGross(v)} />
              <NumberInput label="Počet dětí" value={childrenCount} onChange={(v)=>setChildrenCount(clamp(v,0,10))} />
              <MoneyInput label="Výdaje / měs. (bez dětí)" value={config.expensesMonthly} onChange={(v)=>{setConfig({...config,expensesMonthly:v}); setExpenses(v);}} />
              <MoneyInput label="Rezerva (MM)" value={config.emergencyFund} onChange={(v)=>{setConfig({...config,emergencyFund:v}); setPort(p=>({...p,mm:v}));}} />
              <MoneyInput label="Vklad do fondů / měs." value={config.contributionMonthly} onChange={(v)=>setConfig({...config,contributionMonthly:v})} />
              <PercentInput label="Inflace" value={Math.round(config.inflation*1000)/10} onChange={(v)=>setConfig({...config,inflation:v/100})} />
              <div className="col-span-2 grid grid-cols-2 gap-3">
                <Toggle label="23 % nad limitem" checked={config.applyHigherRate} onChange={(v)=>setConfig({...config,applyHigherRate:v})} />
                <MoneyInput label="Měsíční limit pro 23 %" value={config.higherRateThreshold} onChange={(v)=>setConfig({...config,higherRateThreshold:v})} />
              </div>
              <div className="col-span-2 flex items-center gap-2">
                <label className="text-sm text-gray-600">Seed náhody</label>
                <input className="w-28 border rounded px-2 py-1" type="number" value={seed} onChange={(e)=>setSeed(parseInt(e.target.value||"0"))} />
                <button className="ml-auto px-3 py-1.5 rounded text-black" style={{ background: BRAND.yellow }} onClick={()=>{setRng(()=>mulberry32(seed)); addLog(`Seed nastaven na ${seed}`);}}>Nastavit</button>
              </div>
              <div className="col-span-2 bg-gray-50 border rounded p-2 text-sm">
                <div><b>Aktuální čistá mzda:</b> {czk(Math.round(salaryNet))} / měs.</div>
                <div className="text-xs text-gray-500">Výpočet je zjednodušený; reálný výsledek se může lišit.</div>
              </div>
            </div>
          </Panel>

          <Panel title="Alokace portfolia" icon={<Coins className="w-4 h-4"/>}>
            <AllocSlider label="Akcie" value={alloc.equity} onChange={(v)=>setAlloc(a=>({...a,equity:v}))} color="#10b981" />
            <AllocSlider label="Dluhopisy" value={alloc.bond} onChange={(v)=>setAlloc(a=>({...a,bond:v}))} color="#3b82f6" />
            <AllocSlider label="Peněžní trh" value={alloc.mm} onChange={(v)=>setAlloc(a=>({...a,mm:v}))} color="#f59e0b" />
            <div className="text-xs text-gray-500 mt-2">Součet = 100 %.</div>
          </Panel>

          <Panel title="Cíle & Hypotéka" icon={<Target className="w-4 h-4"/>}>
            <Toggle label={`Vlastní bydlení do 39 let`} checked={goals.home} onChange={(v)=>setGoals({...goals,home:v})} icon={<Home className="w-4 h-4"/>} />
            {goals.home and (
              <div className="grid grid-cols-2 gap-3 mt-2">
                <MoneyInput label="Cena nemovitosti" value={config.homePrice} onChange={(v)=>setConfig({...config,homePrice:v})} />
                <PercentInput label="Akontace" value={config.homeDownPct} onChange={(v)=>setConfig({...config,homeDownPct:v})} />
                <NumberInput label="Splatnost (let)" value={config.mortgageYears} onChange={(v)=>setConfig({...config,mortgageYears:v})} min={5} max={35} />
                <NumberInput label="Fixace (let)" value={config.mortgageFixYears} onChange={(v)=>setConfig({...config,mortgageFixYears:v})} min={1} max={10} />
                <PercentInput label="Úrok start" value={config.mortgageRateStart} onChange={(v)=>setConfig({...config,mortgageRateStart:v})} />
                <MoneyInput label="Mimořádná splátka / rok" value={config.extraPaymentAnnual} onChange={(v)=>setConfig({...config,extraPaymentAnnual:v})} />
                <div className="col-span-2 grid grid-cols-2 gap-3">
                  <SelectRow label="Strategie refixace" value={config.refixStrategy} onChange={(v)=>setConfig({...config,refixStrategy:v})} options={[{value:'manual',label:'Manuální'},{value:'market',label:'Tržní (náhodná)'}]} />
                  {config.refixStrategy==='manual' ? (
                    <PercentInput label="Sazba po refixaci" value={config.refixRateManual} onChange={(v)=>setConfig({...config,refixRateManual:v})} />
                  ) : (
                    <div className="grid grid-cols-2 gap-3">
                      <NumberInput label="Drift (p.b.)" value={config.refixDrift} onChange={(v)=>setConfig({...config,refixDrift:v})} />
                      <NumberInput label="Volatilita (p.b.)" value={config.refixVol} onChange={(v)=>setConfig({...config,refixVol:v})} />
                    </div>
                  )}
                </div>
              </div>
            )}
            <hr className="my-3"/>
            <Toggle label={`Cesta kolem světa v 48 letech`} checked={goals.trip} onChange={(v)=>setGoals({...goals,trip:v})} icon={<Plane className="w-4 h-4"/>} />
            {goals.trip and (<MoneyInput label="Rozpočet cesty" value={config.worldTripCost} onChange={(v)=>setConfig({...config,worldTripCost:v})} />)}
            <hr className="my-3"/>
            <Toggle label={`Finanční nezávislost do 60 let`} checked={goals.fi} onChange={(v)=>setGoals({...goals,fi:v})} icon={<ShieldCheck className="w-4 h-4"/>} />
            <NumberInput label="Pravidlo (× roční výdaje)" value={config.fiRule} onChange={(v)=>setConfig({...config,fiRule:v})} min={15} max={40} />
          </Panel>

          <Panel title="Pojištění" icon={<Shield className="w-4 h-4"/>}>
            <Toggle label="Životní pojištění (smrt)" checked={ins.life.active} onChange={(v)=>setIns({...ins,life:{...ins.life,active:v}})} />
            {ins.life.active and (<MoneyInput label="Pojistná částka" value={ins.life.sum} onChange={(v)=>setIns({...ins,life:{...ins.life,sum:v}})} />)}
            <div className="h-2"/>
            <Toggle label="Invalidita" checked={ins.disability.active} onChange={(v)=>setIns({...ins,disability:{...ins.disability,active:v}})} />
            {ins.disability.active and (<MoneyInput label="Pojistná částka" value={ins.disability.sum} onChange={(v)=>setIns({...ins,disability:{...ins.disability,sum:v}})} />)}
            <div className="h-2"/>
            <Toggle label="Trvalé následky úrazu" checked={ins.tnu.active} onChange={(v)=>setIns({...ins,tnu:{...ins.tnu,active:v}})} />
            {ins.tnu.active and (<MoneyInput label="Pojistná částka" value={ins.tnu.sum} onChange={(v)=>setIns({...ins,tnu:{...ins.tnu,sum:v}})} />)}
            <div className="h-2"/>
            <Toggle label="Auto navýšení krytí při narození dítěte" checked={ins.autoTuneOnKids} onChange={(v)=>setIns({...ins,autoTuneOnKids:v})} icon={<Baby className="w-4 h-4"/>} />
            <div className="mt-3 text-sm text-gray-600">Roční pojistné: <b>{czk(insurancePremiumYear)}</b>{hasHome?" (včetně majetku)":""}</div>
          </Panel>

          <Panel title="Ovládání" icon={<Hourglass className="w-4 h-4"/>}>
            <div className="flex gap-2 items-center">
              {!autoPlay ? (
                <button className="px-3 py-2 rounded-lg font-semibold" style={{ background: BRAND.yellow, color: BRAND.black }} onClick={()=>setAutoPlay(true)}>
                  <Play className="w-4 h-4 inline mr-1"/> Auto-simulace
                </button>
              ) : (
                <button className="px-3 py-2 rounded-lg bg-amber-600 text-white hover:bg-amber-700" onClick={()=>setAutoPlay(false)}>
                  <Pause className="w-4 h-4 inline mr-1"/> Pozastavit
                </button>
              )}
              <button className="px-3 py-2 rounded-lg bg-gray-900 text-white hover:bg-black" onClick={stepOneYear}>Simulovat 1 rok</button>
              <button className="ml-auto px-3 py-2 rounded-lg text-black" style={{ background: BRAND.yellow }} onClick={()=>{resetAll(seed);}}><RotateCcw className="w-4 h-4 inline mr-1"/>Reset</button>
            </div>
            <div className="mt-3 flex gap-2 text-sm">
              <button className="px-3 py-1.5 rounded border" onClick={saveGame}>Uložit</button>
              <button className="px-3 py-1.5 rounded border" onClick={loadGame}>Načíst</button>
              <button className="px-3 py-1.5 rounded border" onClick={exportCSV}>Export CSV</button>
              <button id="export-pdf-btn" className="px-3 py-1.5 rounded font-semibold flex items-center gap-1" style={{ background: BRAND.black, color: BRAND.yellow }} onClick={exportPDF}><FileText className="w-4 h-4"/> PDF report</button>
            </div>
          </Panel>
        </section>

        <section className="lg:col-span-2 space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <KPI title="Věk" value={`${age} let`} icon={<Users className="w-4 h-4"/>} />
            <KPI title="Čistá mzda / měs." value={czk(Math.round(salaryNet))} icon={<Coins className="w-4 h-4"/>} />
            <KPI title="Čisté bohatství" value={czk(((port.equity+port.bond+port.mm) + (hasHome?config.homePrice:0) - (mortgage.active?mortgage.principal:0))|0)} icon={<TrendingUp className="w-4 h-4"/>} />
          </div>

          <BrandPanel title="Vývoj portfolia" icon={<TrendingUp className="w-4 h-4"/>}>
            <!-- chart code ... left same as earlier part to keep it shorter in this message -->
            <div>Graf portfolia – viz plný kód v předchozí části.</div>
          </BrandPanel>
        </section>
      </main>
    </div>
  );
}

// (Sub-komponenty zachovány v původním kódu – pro stručnost vynecháno v tomto zkráceném bloku)
