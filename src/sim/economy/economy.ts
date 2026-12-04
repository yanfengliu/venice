// Closed-loop Venetian Economy, Business P&L, Double-Entry Municipal Treasury & Crate Conservation.
//
// Conservation laws guaranteed by construction:
// 1. Cargo crates: cratesOrdered === cratesPendingAtHub + cratesOnBarges + cratesAtWharves + cratesOnCarts + cratesDelivered
// 2. Municipal treasury: treasuryEur === initialTreasuryEur + totalMunicipalRevEur - totalMunicipalExpEur

import type { BusinessKind, BusinessSite, Canals, SestiereId } from '../../shared/layout.ts';
import { SESTIERE_BY_ID } from '../../shared/sestieri.ts';
import { CONFIG } from '../config.ts';
import type { CargoCommodity, CargoOrder, MarineSim } from '../marine/marine.ts';

export interface WharfCrateTask {
  orderId: number;
  wharfId: string;
  businessId: string;
  commodity: CargoCommodity;
  crates: number;
}

export interface BusinessState {
  site: BusinessSite;
  commodity: CargoCommodity;
  stockUnits: number;
  maxStockUnits: number;
  cratesInOrder: number;
  currentCustomers: number;
  basePriceEur: number;
  currentPriceEur: number;
  openHour: number;
  closeHour: number;
  staffCount: number;
  /** Daily double-entry ledger (EUR) */
  revenueEur: number;
  cogsEur: number;
  wagesEur: number;
  rentEur: number;
  porterFeesEur: number;
  customersServed: number;
  stockouts: number;
  /** Uncollected waste generated in fractional bins */
  wasteAccumulator: number;
}

function commodityFor(kind: BusinessKind): CargoCommodity {
  switch (kind) {
    case 'restaurant':
    case 'market':
    case 'grocery':
      return 'fresh';
    case 'bacaro':
    case 'cafe':
      return 'beverage';
    case 'artisan':
    case 'museum':
      return 'retail';
    case 'hotel':
    case 'hospital':
      return 'hotel';
  }
}

function pricingAndHours(kind: BusinessKind, tier: 1 | 2 | 3): { price: number; open: number; close: number; staff: number; maxStock: number } {
  const tierMult = tier === 3 ? 1.55 : tier === 2 ? 1.0 : 0.72;
  switch (kind) {
    case 'hotel':
      return { price: Math.round(185 * tierMult), open: 0, close: 24, staff: tier * 3, maxStock: 180 };
    case 'restaurant':
      return { price: Math.round(38 * tierMult), open: 11.5, close: 22.5, staff: 5, maxStock: 140 };
    case 'bacaro':
      return { price: Math.round(14 * tierMult), open: 10.5, close: 23.0, staff: 3, maxStock: 120 };
    case 'cafe':
      return { price: Math.round(9.5 * tierMult), open: 6.5, close: 21.0, staff: 3, maxStock: 120 };
    case 'market':
      return { price: Math.round(18 * tierMult), open: 6.5, close: 13.5, staff: 6, maxStock: 260 };
    case 'artisan':
      return { price: Math.round(52 * tierMult), open: 9.5, close: 19.5, staff: 2, maxStock: 90 };
    case 'grocery':
      return { price: Math.round(16 * tierMult), open: 7.5, close: 20.0, staff: 2, maxStock: 150 };
    case 'museum':
      return { price: Math.round(22 * tierMult), open: 9.5, close: 18.0, staff: 6, maxStock: 240 };
    case 'hospital':
      return { price: 0, open: 0, close: 24, staff: 14, maxStock: 240 };
  }
}

export class EconomySim {
  readonly businesses: BusinessState[] = [];
  readonly byId = new Map<string, BusinessState>();
  readonly byKind = new Map<BusinessKind, BusinessState[]>();
  /** Crates unloaded by barges onto rive di carico awaiting Venetian handcart porters. */
  readonly wharfTasks: WharfCrateTask[] = [];
  private readonly wasteWharves: readonly { id: string; x: number; y: number }[];

  // Policy levers (operator-adjustable in Operations panel)
  accessFeeEur: number = CONFIG.economy.defaultAccessFeeEur;

  // Municipal treasury (double-entry exact)
  readonly initialTreasuryEur: number = CONFIG.economy.initialTreasuryEur;
  treasuryEur: number = CONFIG.economy.initialTreasuryEur;
  totalMunicipalRevEur = 0;
  totalMunicipalExpEur = 0;
  accessFeeRevenueEur = 0;
  hotelTaxRevenueEur = 0;
  transitFareRevenueEur = 0;
  speedFineRevenueEur = 0;
  transitSubsidyExpEur = 0;
  moseExpEur = 0;
  wasteExpEur = 0;
  wakeHeritageExpEur = 0;

  // Citywide private GDP & tourism economy totals
  totalBusinessRevenueEur = 0;
  totalGondolaRevenueEur = 0;
  totalTaxiRevenueEur = 0;
  totalPorterIncomeEur = 0;

  // Exact crate conservation counters
  cratesOrdered = 0;
  cratesDeliveredToBusiness = 0;
  cratesOnHandcarts = 0;

  // Exact waste conservation counters (bins)
  wasteBinsGenerated = 0;
  wasteBinsCollected = 0;

  private reorderTimer = 0;
  private ledgerTimer = 0;
  private lastMoseCostSeen = 0;

  constructor(sites: readonly BusinessSite[], canals: Canals) {
    this.wasteWharves = canals.wharves.filter((w) => w.kind === 'waste').map((w) => ({ id: w.id, x: w.x, y: w.y }));

    for (const site of sites) {
      const spec = pricingAndHours(site.kind, site.priceTier);
      const sest = SESTIERE_BY_ID.get(site.sestiere);
      const basePrice = Math.round(spec.price * (sest ? 0.8 + sest.rentFactor * 0.2 : 1) * 10) / 10;
      const state: BusinessState = {
        site,
        commodity: commodityFor(site.kind),
        // Start morning with ~55% stock so early-morning cargo barges & porters get busy right away!
        stockUnits: Math.round(spec.maxStock * 0.55),
        maxStockUnits: spec.maxStock,
        cratesInOrder: 0,
        currentCustomers: 0,
        basePriceEur: basePrice,
        currentPriceEur: basePrice,
        openHour: spec.open,
        closeHour: spec.close,
        staffCount: spec.staff,
        revenueEur: 0,
        cogsEur: 0,
        wagesEur: 0,
        rentEur: 0,
        porterFeesEur: 0,
        customersServed: 0,
        stockouts: 0,
        wasteAccumulator: 0,
      };
      this.businesses.push(state);
      this.byId.set(site.id, state);
      let list = this.byKind.get(site.kind);
      if (!list) {
        list = [];
        this.byKind.set(site.kind, list);
      }
      list.push(state);
    }
  }

  setAccessFee(eur: number): void {
    this.accessFeeEur = Math.max(0, Math.min(30, eur));
  }

  /** Demand multiplier for arriving day-trippers as a function of the Access Fee. */
  dayTripperDemandMultiplier(): number {
    const delta = this.accessFeeEur - CONFIG.economy.defaultAccessFeeEur;
    return Math.max(0.35, Math.min(1.25, Math.exp(-CONFIG.economy.accessFeeElasticity * delta)));
  }

  isOpen(b: BusinessState, hour: number): boolean {
    if (b.openHour === 0 && b.closeHour === 24) return true;
    return hour >= b.openHour && hour < b.closeHour;
  }

  // ---- Municipal ledger helpers (double-entry invariant) ----------------------------------

  private creditMunicipality(eur: number): void {
    if (eur <= 0) return;
    this.totalMunicipalRevEur += eur;
    this.treasuryEur = this.initialTreasuryEur + this.totalMunicipalRevEur - this.totalMunicipalExpEur;
  }

  private debitMunicipality(eur: number): void {
    if (eur <= 0) return;
    this.totalMunicipalExpEur += eur;
    this.treasuryEur = this.initialTreasuryEur + this.totalMunicipalRevEur - this.totalMunicipalExpEur;
  }

  recordAccessFee(): number {
    const fee = this.accessFeeEur;
    if (fee > 0) {
      this.accessFeeRevenueEur += fee;
      this.creditMunicipality(fee);
    }
    return fee;
  }

  recordTransitFare(isResident: boolean): number {
    const fare = isResident ? CONFIG.marine.classes.vaporetto.residentFareEur : CONFIG.marine.classes.vaporetto.fareEur;
    this.transitFareRevenueEur += fare;
    this.creditMunicipality(fare);
    return fare;
  }

  recordSpeedFine(fineEur: number): void {
    this.speedFineRevenueEur += fineEur;
    this.creditMunicipality(fineEur);
  }

  recordWakeErosion(costEur: number): void {
    this.wakeHeritageExpEur += costEur;
    this.debitMunicipality(costEur);
  }

  recordGondolaFare(fareEur: number): void {
    this.totalGondolaRevenueEur += fareEur;
  }

  recordTaxiFare(fareEur: number): void {
    this.totalTaxiRevenueEur += fareEur;
  }

  recordWasteHauled(bins: number): void {
    this.wasteBinsCollected += bins;
    const cost = bins * CONFIG.economy.wasteCostPerBinEur;
    this.wasteExpEur += cost;
    this.debitMunicipality(cost);
  }

  // ---- Business customer transaction & inventory depletion --------------------------------

  /** Serve a customer at business `b`. Returns EUR paid (0 if stocked out). */
  serveCustomer(b: BusinessState, marine: MarineSim): number {
    if (b.site.kind === 'hospital') {
      b.customersServed += 1;
      return 0;
    }
    if (b.stockUnits < 1 && b.site.kind !== 'museum') {
      b.stockouts += 1;
      return 0;
    }
    if (b.site.kind !== 'museum') {
      b.stockUnits = Math.max(0, b.stockUnits - 1);
    }
    const paid = b.currentPriceEur;
    b.revenueEur += paid;
    b.customersServed += 1;
    this.totalBusinessRevenueEur += paid;

    if (b.site.kind === 'hotel') {
      this.hotelTaxRevenueEur += CONFIG.economy.hotelCityTaxEur;
      this.creditMunicipality(CONFIG.economy.hotelCityTaxEur);
    }

    // Generate municipal waste proportional to consumption
    const wastePerSale = b.site.kind === 'restaurant' || b.site.kind === 'market' ? 0.14 : b.site.kind === 'hotel' ? 0.18 : 0.06;
    b.wasteAccumulator += wastePerSale;
    if (b.wasteAccumulator >= 1) {
      const bins = Math.floor(b.wasteAccumulator);
      b.wasteAccumulator -= bins;
      this.wasteBinsGenerated += bins;
      const ww = this.nearestWasteWharf(b.site.x, b.site.y);
      if (ww) marine.addWharfWaste(ww, bins);
    }

    return paid;
  }

  private nearestWasteWharf(x: number, y: number): string | null {
    if (this.wasteWharves.length === 0) return null;
    let best = this.wasteWharves[0].id;
    let bestD = Infinity;
    for (const w of this.wasteWharves) {
      const d = Math.hypot(w.x - x, w.y - y);
      if (d < bestD) {
        bestD = d;
        best = w.id;
      }
    }
    return best;
  }

  // ---- Supply chain handoffs (Cargo Barge -> Wharf Staging -> Handcart Porter -> Business) -

  /** Called by MarineSim when a cargo barge unloads explicit business orders at a wharf. */
  onBargeDeliveredToWharf(wharfId: string, orders: readonly CargoOrder[]): void {
    for (const o of orders) {
      this.wharfTasks.push({
        orderId: o.id,
        wharfId,
        businessId: o.businessId,
        commodity: o.commodity,
        crates: o.crates,
      });
    }
  }

  /** Called by a handcart porter arriving at a wharf to claim the next staged crate batch. */
  claimWharfTask(preferredWharfId?: string): WharfCrateTask | null {
    if (this.wharfTasks.length === 0) return null;
    let idx = preferredWharfId ? this.wharfTasks.findIndex((t) => t.wharfId === preferredWharfId) : 0;
    if (idx === -1) idx = 0;
    const [task] = this.wharfTasks.splice(idx, 1);
    this.cratesOnHandcarts += task.crates;
    return task;
  }

  /** Called when a handcart porter reaches the business door and unloads the crates. */
  completePorterDelivery(task: WharfCrateTask): void {
    this.cratesOnHandcarts -= task.crates;
    this.cratesDeliveredToBusiness += task.crates;
    const b = this.byId.get(task.businessId);
    if (b) {
      b.cratesInOrder = Math.max(0, b.cratesInOrder - task.crates);
      b.stockUnits = Math.min(b.maxStockUnits, b.stockUnits + task.crates * CONFIG.economy.unitsPerCrate);
      const fee = task.crates * CONFIG.economy.porterFeePerCrateEur;
      b.porterFeesEur += fee;
      this.totalPorterIncomeEur += fee;
    }
  }

  /** Exact crate balance audit against MarineSim queues and cargo barges. */
  crateConservationAudit(marine: MarineSim): {
    ordered: number;
    pendingHub: number;
    onBarges: number;
    atWharves: number;
    onHandcarts: number;
    delivered: number;
    discrepancy: number;
  } {
    const pendingHub = marine.pendingCargo.reduce((s, o) => s + o.crates, 0);
    const onBarges = marine.vessels.reduce((s, v) => s + v.cargoManifest.reduce((m, o) => m + o.crates, 0), 0);
    const atWharves = this.wharfTasks.reduce((s, t) => s + t.crates, 0);
    const accounted = pendingHub + onBarges + atWharves + this.cratesOnHandcarts + this.cratesDeliveredToBusiness;
    return {
      ordered: this.cratesOrdered,
      pendingHub,
      onBarges,
      atWharves,
      onHandcarts: this.cratesOnHandcarts,
      delivered: this.cratesDeliveredToBusiness,
      discrepancy: this.cratesOrdered - accounted,
    };
  }

  /** Advance economic accruals, dynamic pricing and inventory reordering. */
  step(secondsOfDay: number, dt: number, marine: MarineSim, moseTotalCostEur: number): void {
    const hour = secondsOfDay / 3600;

    // Sync incremental MOSE operating expense into municipal ledger
    const moseDelta = moseTotalCostEur - this.lastMoseCostSeen;
    if (moseDelta > 0) {
      this.lastMoseCostSeen = moseTotalCostEur;
      this.moseExpEur += moseDelta;
      this.debitMunicipality(moseDelta);
    }

    // Continuous ACTV transit operating subsidy
    const subsidy = (CONFIG.economy.transitSubsidyPerDayEur * dt) / CONFIG.daySeconds;
    this.transitSubsidyExpEur += subsidy;
    this.debitMunicipality(subsidy);

    // Every 60 simulated seconds: accrue business staff wages, rent and dynamic prices
    this.ledgerTimer += dt;
    if (this.ledgerTimer >= 60) {
      const spanS = this.ledgerTimer;
      this.ledgerTimer = 0;
      const hours = spanS / 3600;
      for (const b of this.businesses) {
        const open = this.isOpen(b, hour);
        if (open) {
          b.wagesEur += b.staffCount * CONFIG.economy.staffWagePerHourEur * hours;
        }
        const rentMult = SESTIERE_BY_ID.get(b.site.sestiere)?.rentFactor ?? 1;
        b.rentEur += (b.site.capacity * 0.55 * rentMult * spanS) / CONFIG.daySeconds * 24;

        // Dynamic hotel & hospitality pricing reacting to occupancy ratio
        const occRatio = b.currentCustomers / Math.max(1, b.site.capacity);
        const priceFactor = b.site.kind === 'hotel' ? 0.85 + occRatio * 0.45 : 0.94 + occRatio * 0.16;
        b.currentPriceEur = Math.round(b.basePriceEur * priceFactor * 10) / 10;
      }
    }

    // Every 90 simulated seconds: inspect business inventories and dispatch wholesale barge orders
    this.reorderTimer += dt;
    if (this.reorderTimer >= 90) {
      this.reorderTimer = 0;
      for (const b of this.businesses) {
        if (b.site.kind === 'museum' || b.site.kind === 'hospital') continue;
        const effectiveUnits = b.stockUnits + b.cratesInOrder * CONFIG.economy.unitsPerCrate;
        if (effectiveUnits < b.maxStockUnits * CONFIG.economy.reorderFraction) {
          const deficit = b.maxStockUnits * 0.85 - effectiveUnits;
          const crates = Math.max(1, Math.min(8, Math.ceil(deficit / CONFIG.economy.unitsPerCrate)));
          const wholesaleCost = crates * CONFIG.economy.crateCostEur[b.commodity];
          b.cogsEur += wholesaleCost;
          b.cratesInOrder += crates;
          this.cratesOrdered += crates;
          marine.enqueueCargoOrder(b.commodity, crates, b.site.wharfId, b.site.id);
        }
      }
    }
  }

  /** Aggregate economic snapshot by sestiere for Boards & Ops UI. */
  sestiereStats(): Map<SestiereId, { revenueEur: number; profitEur: number; stockouts: number; customers: number; avgOcc: number }> {
    const map = new Map<SestiereId, { revenueEur: number; profitEur: number; stockouts: number; customers: number; avgOcc: number; n: number }>();
    for (const b of this.businesses) {
      const sid = b.site.sestiere;
      let row = map.get(sid);
      if (!row) {
        row = { revenueEur: 0, profitEur: 0, stockouts: 0, customers: 0, avgOcc: 0, n: 0 };
        map.set(sid, row);
      }
      row.revenueEur += b.revenueEur;
      row.profitEur += b.revenueEur - b.cogsEur - b.wagesEur - b.rentEur - b.porterFeesEur;
      row.stockouts += b.stockouts;
      row.customers += b.customersServed;
      row.avgOcc += b.currentCustomers / Math.max(1, b.site.capacity);
      row.n += 1;
    }
    const out = new Map<SestiereId, { revenueEur: number; profitEur: number; stockouts: number; customers: number; avgOcc: number }>();
    for (const [k, v] of map) {
      out.set(k, {
        revenueEur: v.revenueEur,
        profitEur: v.profitEur,
        stockouts: v.stockouts,
        customers: v.customers,
        avgOcc: v.n > 0 ? v.avgOcc / v.n : 0,
      });
    }
    return out;
  }

  totalCityGdpEur(): number {
    return this.totalBusinessRevenueEur + this.totalGondolaRevenueEur + this.totalTaxiRevenueEur + this.transitFareRevenueEur + this.totalPorterIncomeEur;
  }

  checksum(): number {
    const a = Math.round(this.treasuryEur * 100);
    const b = Math.round(this.totalBusinessRevenueEur * 100);
    return (
      Math.imul(a, 73856093) ^
      Math.imul(b, 19349663) ^
      Math.imul(this.cratesOrdered, 83492791) ^
      Math.imul(this.cratesDeliveredToBusiness, 2654435761)
    ) >>> 0;
  }
}
