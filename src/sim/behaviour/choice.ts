// Pure domain-independent discrete-choice behavioral rules (zero imports outside src/sim/behaviour/).

import { clamp, logitChoose } from './geometry.ts';

export type TravelMode = 'walk' | 'vaporetto' | 'waterTaxi' | 'gondola';

export interface ModeChoiceInput {
  walkDistM: number;
  vaporettoFareEur: number;
  taxiFareEur: number;
  gondolaFareEur: number;
  budgetEur: number;
  fatigue: number; // 0..1
  outdoorAppeal: number; // 0..1 (rain/Acqua Alta lowers walking & gondola appeal)
  isTourist: boolean;
  hasVaporettoOption: boolean;
  hasGondolaOption: boolean;
  floodedRoute: boolean;
}

/** Multinomial logit travel mode choice between walking, vaporetto, water taxi and gondola. */
export function chooseTravelMode(input: ModeChoiceInput, u: number): TravelMode {
  const modes: TravelMode[] = ['walk'];
  const utils: number[] = [];

  // Utility of walking: free, scenic in clear weather, penalized by distance, fatigue, rain and flood
  const distKm = input.walkDistM / 1000;
  const walkU =
    2.4 -
    distKm * (1.8 + input.fatigue * 2.2) -
    (1 - input.outdoorAppeal) * 2.4 -
    (input.floodedRoute ? 1.8 : 0);
  utils.push(walkU);

  if (input.hasVaporettoOption && input.budgetEur >= input.vaporettoFareEur) {
    modes.push('vaporetto');
    const costRatio = input.vaporettoFareEur / Math.max(10, input.budgetEur);
    const vapU =
      0.8 +
      distKm * 1.45 +
      input.fatigue * 1.6 +
      (1 - input.outdoorAppeal) * 1.5 +
      (input.floodedRoute ? 1.4 : 0) -
      costRatio * 4.2;
    utils.push(vapU);
  }

  if (input.isTourist && input.budgetEur >= input.taxiFareEur * 1.2 && distKm > 0.55) {
    modes.push('waterTaxi');
    const costRatio = input.taxiFareEur / Math.max(20, input.budgetEur);
    const taxiU = 0.25 + distKm * 1.35 + input.fatigue * 1.4 + (1 - input.outdoorAppeal) * 1.3 - costRatio * 3.4;
    utils.push(taxiU);
  }

  if (input.isTourist && input.hasGondolaOption && input.budgetEur >= input.gondolaFareEur * 1.15 && input.outdoorAppeal > 0.55) {
    modes.push('gondola');
    const costRatio = input.gondolaFareEur / Math.max(20, input.budgetEur);
    const gondU = 0.75 + input.outdoorAppeal * 1.4 - costRatio * 2.8;
    utils.push(gondU);
  }

  const pick = logitChoose(utils, 0.75, u);
  return modes[Math.max(0, pick)];
}

export type ActivityGoal = 'cafe' | 'market' | 'restaurant' | 'bacaro' | 'artisan' | 'museum' | 'campo' | 'grocery' | 'home' | 'depart';

export interface ActivityChoiceInput {
  hour: number; // 0..24
  isResident: boolean;
  isDayTripper: boolean;
  hunger: number; // 0..1
  fatigue: number; // 0..1
  budgetEur: number;
  outdoorAppeal: number;
  stopsDone: number;
}

/** Time-of-day and need-driven discrete choice for a person's next urban activity. */
export function chooseNextActivity(input: ActivityChoiceInput, u: number): ActivityGoal {
  const { hour, isResident, isDayTripper, hunger, fatigue, budgetEur, outdoorAppeal, stopsDone } = input;

  // Day-trippers head back to Santa Lucia / Piazzale Roma / Ferries in late afternoon or when exhausted/broke
  if (isDayTripper && (hour >= 19.5 || (hour >= 16.5 && stopsDone >= 3) || fatigue > 0.88 || budgetEur < 8)) {
    return 'depart';
  }
  // Residents and hotel guests return home/hotel late at night or when exhausted
  if (!isDayTripper && (hour >= 22.8 || hour < 6.0 || fatigue > 0.9)) {
    return 'home';
  }

  const goals: ActivityGoal[] = [];
  const utils: number[] = [];
  const add = (g: ActivityGoal, score: number): void => {
    goals.push(g);
    utils.push(score);
  };

  // Morning espresso & pastry (06:30–11:00) or afternoon gelato (14:00–17:30)
  const cafeWindow = (hour >= 6.5 && hour <= 11.2) || (hour >= 14.0 && hour <= 17.5);
  add('cafe', (cafeWindow ? 1.8 : 0.3) + hunger * 1.4 - (budgetEur < 6 ? 4 : 0));

  // Rialto Market (07:00–13:00)
  if (hour >= 7.0 && hour <= 13.0) {
    add('market', (isResident ? 2.2 : 1.5) + outdoorAppeal * 0.6);
  }

  // Lunch (11:45–14:45) and Dinner (18:45–22:00)
  const mealWindow = (hour >= 11.75 && hour <= 14.75) || (hour >= 18.75 && hour <= 22.0);
  if (budgetEur >= 18) {
    add('restaurant', (mealWindow ? 2.6 : -0.2) + hunger * 2.8 + (1 - outdoorAppeal) * 0.7);
  }

  // Venetian bacaro / spritz aperitivo (16:30–21:30) or midday cicchetti
  const aperitivo = hour >= 16.5 && hour <= 21.5;
  if (budgetEur >= 8) {
    add('bacaro', (aperitivo ? 2.5 : 0.6) + hunger * 1.2 + (isResident ? 0.6 : 0.2));
  }

  // Museums & cultural sites (09:30–18:00) — extra attractive in rain or Acqua Alta!
  if (hour >= 9.5 && hour <= 18.0 && budgetEur >= 14) {
    add('museum', (isResident ? 0.1 : 1.9) + (1 - outdoorAppeal) * 1.6);
  }

  // Artisan glass, mask & boutique browsing (09:30–19:30)
  if (hour >= 9.5 && hour <= 19.5 && budgetEur >= 15) {
    add('artisan', (isResident ? 0.4 : 1.6) + (1 - outdoorAppeal) * 0.5);
  }

  // Local grocery / bakery (residents mostly, 07:30–20:00)
  if (hour >= 7.5 && hour <= 20.0 && isResident) {
    add('grocery', 1.9 + hunger * 0.8);
  }

  // Strolling & socializing in Piazza San Marco / Campi
  add('campo', 1.0 + outdoorAppeal * 1.5 - fatigue * 1.0);

  if (isDayTripper && hour >= 15.5) add('depart', (hour - 15.0) * 0.9 + fatigue * 1.5);
  if (!isDayTripper && hour >= 20.5) add('home', (hour - 20.0) * 1.1 + fatigue * 1.8);

  const pick = logitChoose(utils, 0.85, u);
  return goals[Math.max(0, pick)];
}

export interface VenueCandidate {
  distanceM: number;
  priceEur: number;
  queueRatio: number; // occupancy / capacity
  inStock: boolean;
  prestige: number; // 1..3
}

/** Logit selection across candidate Venetian businesses. */
export function chooseVenueIndex(candidates: readonly VenueCandidate[], budgetEur: number, u: number): number {
  if (candidates.length === 0) return -1;
  const utils = candidates.map((c) => {
    const distPen = (c.distanceM / 1000) * 1.9;
    const pricePen = (c.priceEur / Math.max(12, budgetEur)) * 3.0;
    const queuePen = clamp(c.queueRatio, 0, 2) * 1.8;
    const stockPen = c.inStock ? 0 : 4.5;
    return 1.5 + c.prestige * 0.35 - distPen - pricePen - queuePen - stockPen;
  });
  return logitChoose(utils, 0.7, u);
}

/** Picks an index with probability in proportion to its weight, given a uniform draw `u` in [0, 1); weights that
 *  are not positive are never picked. Returns -1 when no weight is positive. */
export function pickWeighted(weights: ArrayLike<number>, u: number): number {
  let total = 0;
  for (let i = 0; i < weights.length; i += 1) if (weights[i] > 0) total += weights[i];
  if (!(total > 0)) return -1;
  const target = clamp(u, 0, 0.999999999) * total;
  let acc = 0;
  let last = -1;
  for (let i = 0; i < weights.length; i += 1) {
    const w = weights[i];
    if (!(w > 0)) continue;
    acc += w;
    last = i;
    if (target < acc) return i;
  }
  return last;
}
