const TURNS = 60;
const COORD_TURNS = 9;
const WORKER_TURNS = TURNS - COORD_TURNS;
const BASE = 12000;
const GROW = 3200;
const COORD_GROW = 2200;
const CAP = 200000;
const ROLL = 90000;
const HO = 3000;

function simulate({ turns, grow, rollAt = 0, handoff = 0, cap = CAP, base = BASE }) {
  let c = base;
  let totalIn = 0;
  let events = 0;
  for (let i = 0; i < turns; i++) {
    c += grow;
    if (rollAt > 0 && c > rollAt) {
      c = base + handoff;
      events++;
    } else if (rollAt === 0 && c > cap) {
      totalIn += c;
      c = base + 18000;
      events++;
    }
    totalIn += c;
  }
  return { totalIn, events };
}

const eff = (t, h) => (t * (1 - h) + t * h * 0.1) / 1e6;
const pctSaved = (base, next) => +((1 - next / base) * 100).toFixed(1);

const single = simulate({ turns: TURNS, grow: GROW });
const rollover = simulate({ turns: TURNS, grow: GROW, rollAt: ROLL, handoff: HO });

const coordinator = simulate({ turns: COORD_TURNS, grow: COORD_GROW });
const workerNoRoll = simulate({ turns: WORKER_TURNS, grow: GROW });
const workerRoll = simulate({ turns: WORKER_TURNS, grow: GROW, rollAt: ROLL, handoff: HO });

console.log(
  JSON.stringify(
    {
      model: {
        turns: TURNS,
        coordinatorTurns: COORD_TURNS,
        workerTurns: WORKER_TURNS,
        baseTokens: BASE,
        workerGrowPerTurn: GROW,
        coordinatorGrowPerTurn: COORD_GROW,
        singleCapTokens: CAP,
        rolloverThresholdTokens: ROLL,
        handoffTokens: HO,
      },
      single: { totalIn: single.totalIn, compactions: single.events },
      rollover: { totalIn: rollover.totalIn, rollovers: rollover.events },
      savingsPct: pctSaved(single.totalIn, rollover.totalIn),
      perTier: {
        coordinator: {
          turns: COORD_TURNS,
          totalIn: coordinator.totalIn,
          totalInM: +(coordinator.totalIn / 1e6).toFixed(2),
          quotaSavedVsSinglePct: pctSaved(single.totalIn, coordinator.totalIn),
        },
        workerNoRoll: {
          turns: WORKER_TURNS,
          totalIn: workerNoRoll.totalIn,
          totalInM: +(workerNoRoll.totalIn / 1e6).toFixed(2),
        },
        workerRoll: {
          turns: WORKER_TURNS,
          totalIn: workerRoll.totalIn,
          totalInM: +(workerRoll.totalIn / 1e6).toFixed(2),
          rollovers: workerRoll.events,
          savingsPct: pctSaved(workerNoRoll.totalIn, workerRoll.totalIn),
        },
      },
      cache: [0, 0.5, 0.8, 0.9].map((h) => ({
        hitPct: h * 100,
        single: +eff(single.totalIn, h).toFixed(3),
        rollover: +eff(rollover.totalIn, h).toFixed(3),
        pct: pctSaved(eff(single.totalIn, h), eff(rollover.totalIn, h)),
      })),
    },
    null,
    2
  )
);
