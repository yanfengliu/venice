// Closed-loop Venetian Economy, Business P&L, Double-Entry Integer-Cent Ledger & Conservation.
//
// Conservation laws guaranteed by construction:
// 1. Cargo crates: cratesOrdered === pendingHub + stagedOnBarges + loadedOnBarges + atWharves + onHandcarts + delivered
// 2. Inventory units: openingUnits + unitsReceived === unitsSold + closingUnits (zero capacity-clamp loss)
// 3. Double-entry ledger: sum(all debits) === sum(all credits) to the exact euro-cent
// 4. Buyer wallet parity: sum(customer wallet debits) === business revenue + hotel tax + access fees + transit + gondola + taxi fares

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
  openingUnits: number;
  stockUnits: number;
  maxStockUnits: number;
  unitsReceived: number;
  unitsSold: number;
  unitCostCents: number;
  cratesInOrder: number;
  currentCustomers: number;
  occupiedRooms: number;
  basePriceEur: number;
  currentPriceEur: number;
  openHour: number;
  closeHour: number;
  staffCount: number;
  /** Daily integer-cent ledger backing EUR getters */
  revenueCents: number;
  cogsCents: number;
  wagesCents: number;
  rentCents: number;
  porterFeesCents: number;
  /** Convenience EUR fields kept synchronized with exact cent counters */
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

export interface SaleResult {
  ok: boolean;
  reason?: 'closed' | 'stockout' | 'insufficient-funds';
  paidCents: number;
  taxCents: number;
  totalChargedCents: number;
}

export type LedgerAccount =
  | 'opening_equity'
  | 'customer_wallet'
  | 'business_cash'
  | 'business_revenue'
  | 'business_inventory'
  | 'business_cogs'
  | 'wholesale_payable'
  | 'business_wages'
  | 'business_rent'
  | 'business_porter_fees'
  | 'employee_wages'
  | 'landlords'
  | 'porter_income'
  | 'gondola_revenue'
  | 'taxi_revenue'
  | 'municipal_treasury'
  | 'municipal_access_fee_rev'
  | 'municipal_hotel_tax_rev'
  | 'municipal_transit_fare_rev'
  | 'municipal_fine_rev'
  | 'municipal_subsidy_exp'
  | 'municipal_mose_exp'
  | 'municipal_waste_exp'
  | 'municipal_wake_exp'
  | 'external_fines'
  | 'municipal_vendors';

function toCents(eur: number): number {
  return Math.round(eur * 100);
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
      return { price: Math.round(145 * tierMult), open: 0, close: 24, staff: tier * 3, maxStock: 180 };
    case 'restaurant':
      return { price: Math.round(36 * tierMult), open: 11.5, close: 22.5, staff: 5, maxStock: 144 };
    case 'bacaro':
      return { price: Math.round(14 * tierMult), open: 10.5, close: 23.0, staff: 3, maxStock: 126 };
    case 'cafe':
      return { price: Math.round(9.5 * tierMult), open: 6.5, close: 21.0, staff: 3, maxStock: 126 };
    case 'market':
      return { price: Math.round(18 * tierMult), open: 6.5, close: 13.5, staff: 6, maxStock: 252 };
    case 'artisan':
      return { price: Math.round(48 * tierMult), open: 9.5, close: 19.5, staff: 2, maxStock: 90 };
    case 'grocery':
      return { price: Math.round(15 * tierMult), open: 7.5, close: 20.0, staff: 2, maxStock: 144 };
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

  // True double-entry general ledger (exact integer euro-cents)
  private readonly debits = new Map<LedgerAccount, number>();
  private readonly credits = new Map<LedgerAccount, number>();
  totalPostings = 0;

  // Policy levers (operator-adjustable in Operations panel)
  accessFeeEur: number = CONFIG.economy.defaultAccessFeeEur;

  // Integer-cent authoritative municipal & city counters
  readonly initialTreasuryCents: number = toCents(CONFIG.economy.initialTreasuryEur);
  readonly initialTreasuryEur: number = CONFIG.economy.initialTreasuryEur;
  treasuryCents: number = toCents(CONFIG.economy.initialTreasuryEur);
  totalMunicipalRevCents = 0;
  totalMunicipalExpCents = 0;
  accessFeeRevenueCents = 0;
  hotelTaxRevenueCents = 0;
  transitFareRevenueCents = 0;
  speedFineRevenueCents = 0;
  transitSubsidyExpCents = 0;
  moseExpCents = 0;
  wasteExpCents = 0;
  wakeHeritageExpCents = 0;

  totalBusinessRevenueCents = 0;
  totalGondolaRevenueCents = 0;
  totalTaxiRevenueCents = 0;
  totalPorterIncomeCents = 0;
  totalCustomerReceiptsCents = 0;

  // Synchronized EUR views for UI & legacy accessors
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
  totalBusinessRevenueEur = 0;
  totalGondolaRevenueEur = 0;
  totalTaxiRevenueEur = 0;
  totalPorterIncomeEur = 0;

  // Exact crate conservation counters
  cratesOrdered = 0;
  cratesLoadedOnBarges = 0;
  cratesArrivedAtWharf = 0;
  cratesDeliveredToBusiness = 0;
  /** Crates claimed by a porter who is still en route to the wharf (physically still at the wharf, F8). */
  cratesReservedAtWharf = 0;
  /** Crates physically loaded onto handcarts after the porter arrived at the wharf. */
  cratesOnHandcarts = 0;

  // Exact waste conservation counters (bins)
  wasteBinsGenerated = 0;
  wasteBinsCollected = 0;

  private reorderTimer = 0;
  private ledgerTimer = 0;
  private subsidyAccCents = 0;
  private wakeAccCents = 0;
  private lastMoseCostCents = 0;

  constructor(sites: readonly BusinessSite[], canals: Canals) {
    this.wasteWharves = canals.wharves.filter((w) => w.kind === 'waste').map((w) => ({ id: w.id, x: w.x, y: w.y }));

    // Opening municipal treasury balance sheet entry
    this.post('municipal_treasury', 'opening_equity', this.initialTreasuryCents);

    for (let i = 0; i < sites.length; i += 1) {
      const site = sites[i];
      const spec = pricingAndHours(site.kind, site.priceTier);
      const sest = SESTIERE_BY_ID.get(site.sestiere);
      const basePrice = Math.round(spec.price * (sest ? 0.8 + sest.rentFactor * 0.2 : 1) * 10) / 10;
      const commodity = commodityFor(site.kind);
      const unitCostCents = Math.round((CONFIG.economy.crateCostEur[commodity] * 100) / CONFIG.economy.unitsPerCrate);
      // Stagger opening inventory across 32%–55% so morning cargo barges & porters start working naturally
      const openFrac = site.kind === 'museum' || site.kind === 'hospital' ? 0.6 : 0.32 + ((i * 7) % 5) * 0.05;
      const openingUnits = Math.round(spec.maxStock * openFrac);
      if (openingUnits > 0 && site.kind !== 'museum' && site.kind !== 'hospital') {
        this.post('business_inventory', 'opening_equity', openingUnits * unitCostCents);
      }

      const state: BusinessState = {
        site,
        commodity,
        openingUnits,
        stockUnits: openingUnits,
        maxStockUnits: spec.maxStock,
        unitsReceived: 0,
        unitsSold: 0,
        unitCostCents,
        cratesInOrder: 0,
        currentCustomers: 0,
        occupiedRooms: 0,
        basePriceEur: basePrice,
        currentPriceEur: basePrice,
        openHour: spec.open,
        closeHour: spec.close,
        staffCount: spec.staff,
        revenueCents: 0,
        cogsCents: 0,
        wagesCents: 0,
        rentCents: 0,
        porterFeesCents: 0,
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

  /** Record one balanced double-entry journal posting in exact integer euro-cents. */
  private post(debitAcct: LedgerAccount, creditAcct: LedgerAccount, cents: number): void {
    const c = Math.round(cents);
    if (c <= 0) return;
    this.debits.set(debitAcct, (this.debits.get(debitAcct) ?? 0) + c);
    this.credits.set(creditAcct, (this.credits.get(creditAcct) ?? 0) + c);
    this.totalPostings += 1;
  }

  accountNetCents(acct: LedgerAccount): number {
    return (this.debits.get(acct) ?? 0) - (this.credits.get(acct) ?? 0);
  }

  accountDebitsCents(acct: LedgerAccount): number {
    return this.debits.get(acct) ?? 0;
  }

  accountCreditsCents(acct: LedgerAccount): number {
    return this.credits.get(acct) ?? 0;
  }

  private syncEur(): void {
    this.treasuryCents = this.accountNetCents('municipal_treasury');
    this.treasuryEur = this.treasuryCents / 100;
    this.totalMunicipalRevEur = this.totalMunicipalRevCents / 100;
    this.totalMunicipalExpEur = this.totalMunicipalExpCents / 100;
    this.accessFeeRevenueEur = this.accessFeeRevenueCents / 100;
    this.hotelTaxRevenueEur = this.hotelTaxRevenueCents / 100;
    this.transitFareRevenueEur = this.transitFareRevenueCents / 100;
    this.speedFineRevenueEur = this.speedFineRevenueCents / 100;
    this.transitSubsidyExpEur = this.transitSubsidyExpCents / 100;
    this.moseExpEur = this.moseExpCents / 100;
    this.wasteExpEur = this.wasteExpCents / 100;
    this.wakeHeritageExpEur = this.wakeHeritageExpCents / 100;
    this.totalBusinessRevenueEur = this.totalBusinessRevenueCents / 100;
    this.totalGondolaRevenueEur = this.totalGondolaRevenueCents / 100;
    this.totalTaxiRevenueEur = this.totalTaxiRevenueCents / 100;
    this.totalPorterIncomeEur = this.totalPorterIncomeCents / 100;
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

  // ---- Municipal & transport double-entry postings ----------------------------------------

  /** Charge day-tripper Access Fee (Contributo di Accesso) atomically against visitor budget. */
  recordAccessFee(buyerBudgetCents: number): number {
    const feeCents = toCents(this.accessFeeEur);
    if (feeCents <= 0 || buyerBudgetCents < feeCents) return 0;
    this.post('municipal_treasury', 'municipal_access_fee_rev', feeCents);
    this.accessFeeRevenueCents += feeCents;
    this.totalMunicipalRevCents += feeCents;
    this.totalCustomerReceiptsCents += feeCents;
    this.syncEur();
    return feeCents;
  }

  /** Charge ACTV vaporetto fare atomically against rider budget. Returns charged cents (0 if insufficient funds). */
  recordTransitFare(isResident: boolean, buyerBudgetCents: number): number {
    const fareCents = toCents(isResident ? CONFIG.marine.classes.vaporetto.residentFareEur : CONFIG.marine.classes.vaporetto.fareEur);
    if (buyerBudgetCents < fareCents) return 0;
    this.post('municipal_treasury', 'municipal_transit_fare_rev', fareCents);
    this.transitFareRevenueCents += fareCents;
    this.totalMunicipalRevCents += fareCents;
    this.totalCustomerReceiptsCents += fareCents;
    this.syncEur();
    return fareCents;
  }

  recordSpeedFine(fineEur: number): void {
    const c = toCents(fineEur);
    if (c <= 0) return;
    this.post('municipal_treasury', 'municipal_fine_rev', c);
    this.speedFineRevenueCents += c;
    this.totalMunicipalRevCents += c;
    this.syncEur();
  }

  recordWakeErosion(costEur: number): void {
    if (costEur <= 0) return;
    this.wakeAccCents += costEur * 100;
    const whole = Math.floor(this.wakeAccCents);
    if (whole > 0) {
      this.wakeAccCents -= whole;
      this.post('municipal_wake_exp', 'municipal_treasury', whole);
      this.wakeHeritageExpCents += whole;
      this.totalMunicipalExpCents += whole;
      this.syncEur();
    }
  }

  /** Charge tracked gondola fare atomically against rider budget. */
  recordGondolaFare(fareEur: number, buyerBudgetCents: number): number {
    const c = toCents(fareEur);
    if (c <= 0 || buyerBudgetCents < c) return 0;
    this.post('business_cash', 'gondola_revenue', c);
    this.totalGondolaRevenueCents += c;
    this.totalCustomerReceiptsCents += c;
    this.syncEur();
    return c;
  }

  /** Charge tracked water-taxi fare atomically against rider budget. */
  recordTaxiFare(fareEur: number, buyerBudgetCents: number): number {
    const c = toCents(fareEur);
    if (c <= 0 || buyerBudgetCents < c) return 0;
    this.post('business_cash', 'taxi_revenue', c);
    this.totalTaxiRevenueCents += c;
    this.totalCustomerReceiptsCents += c;
    this.syncEur();
    return c;
  }

  recordWasteHauled(bins: number): void {
    const wholeBins = Math.max(0, Math.floor(bins));
    if (wholeBins <= 0) return;
    this.wasteBinsCollected += wholeBins;
    const c = toCents(wholeBins * CONFIG.economy.wasteCostPerBinEur);
    this.post('municipal_waste_exp', 'municipal_treasury', c);
    this.wasteExpCents += c;
    this.totalMunicipalExpCents += c;
    this.syncEur();
  }

  // ---- Atomic customer checkout, hotel room booking & true COGS on sale -------------------

  /** Book one occupied hotel night for an overnight guest (room payment + Imposta di Soggiorno).
   *  Set `occupyNewRoom=false` for continuing multi-night billing of an already-occupied room. */
  bookHotelNight(hotel: BusinessState, guestBudgetCents: number, marine: MarineSim, occupyNewRoom = true): SaleResult {
    if (hotel.site.kind !== 'hotel') return { ok: false, reason: 'closed', paidCents: 0, taxCents: 0, totalChargedCents: 0 };
    if (occupyNewRoom && hotel.occupiedRooms >= hotel.site.capacity) {
      return { ok: false, reason: 'closed', paidCents: 0, taxCents: 0, totalChargedCents: 0 };
    }
    const roomCents = toCents(hotel.currentPriceEur);
    const taxCents = toCents(CONFIG.economy.hotelCityTaxEur);
    const total = roomCents + taxCents;
    if (guestBudgetCents < total) {
      return { ok: false, reason: 'insufficient-funds', paidCents: 0, taxCents: 0, totalChargedCents: 0 };
    }
    // Atomic posting: guest pays hotel room + city tourist tax; recognize housekeeping COGS if stocked
    this.post('business_cash', 'business_revenue', roomCents);
    this.post('municipal_treasury', 'municipal_hotel_tax_rev', taxCents);
    hotel.revenueCents += roomCents;
    hotel.revenueEur = hotel.revenueCents / 100;
    hotel.customersServed += 1;
    if (occupyNewRoom) hotel.occupiedRooms += 1;
    this.totalBusinessRevenueCents += roomCents;
    this.hotelTaxRevenueCents += taxCents;
    this.totalMunicipalRevCents += taxCents;
    this.totalCustomerReceiptsCents += total;

    if (hotel.stockUnits >= 1) {
      hotel.stockUnits -= 1;
      hotel.unitsSold += 1;
      hotel.cogsCents += hotel.unitCostCents;
      hotel.cogsEur = hotel.cogsCents / 100;
      this.post('business_cogs', 'business_inventory', hotel.unitCostCents);
    }

    this.accumulateWaste(hotel, 0.18, marine);
    this.syncEur();
    return { ok: true, paidCents: roomCents, taxCents, totalChargedCents: total };
  }

  /** Release one occupied hotel room when a departing overnight guest checks out (F12). */
  checkoutHotelGuest(hotel: BusinessState): void {
    if (hotel.site.kind !== 'hotel') return;
    hotel.occupiedRooms = Math.max(0, hotel.occupiedRooms - 1);
  }

  /** Atomic customer checkout validating opening hours, inventory and buyer funds as one transaction. */
  serveCustomer(b: BusinessState, hour: number, buyerBudgetCents: number, marine: MarineSim): SaleResult {
    if (!this.isOpen(b, hour)) {
      return { ok: false, reason: 'closed', paidCents: 0, taxCents: 0, totalChargedCents: 0 };
    }
    if (b.site.kind === 'hospital') {
      b.customersServed += 1;
      return { ok: true, paidCents: 0, taxCents: 0, totalChargedCents: 0 };
    }
    const usesStock = b.site.kind !== 'museum';
    if (usesStock && b.stockUnits < 1) {
      b.stockouts += 1;
      return { ok: false, reason: 'stockout', paidCents: 0, taxCents: 0, totalChargedCents: 0 };
    }

    const priceCents = toCents(b.currentPriceEur);
    const taxCents = b.site.kind === 'hotel' ? toCents(CONFIG.economy.hotelCityTaxEur) : 0;
    const total = priceCents + taxCents;
    if (buyerBudgetCents < total) {
      return { ok: false, reason: 'insufficient-funds', paidCents: 0, taxCents: 0, totalChargedCents: 0 };
    }

    // Atomic execution: deplete inventory, recognize COGS on sale, post revenue & hotel tax
    if (usesStock) {
      b.stockUnits -= 1;
      b.unitsSold += 1;
      b.cogsCents += b.unitCostCents;
      b.cogsEur = b.cogsCents / 100;
      this.post('business_cogs', 'business_inventory', b.unitCostCents);
    }

    this.post('business_cash', 'business_revenue', priceCents);
    b.revenueCents += priceCents;
    b.revenueEur = b.revenueCents / 100;
    b.customersServed += 1;
    this.totalBusinessRevenueCents += priceCents;
    this.totalCustomerReceiptsCents += total;

    if (taxCents > 0) {
      this.post('municipal_treasury', 'municipal_hotel_tax_rev', taxCents);
      this.hotelTaxRevenueCents += taxCents;
      this.totalMunicipalRevCents += taxCents;
    }

    const wastePerSale = b.site.kind === 'restaurant' || b.site.kind === 'market' ? 0.14 : b.site.kind === 'hotel' ? 0.18 : 0.06;
    this.accumulateWaste(b, wastePerSale, marine);
    this.syncEur();
    return { ok: true, paidCents: priceCents, taxCents, totalChargedCents: total };
  }

  private accumulateWaste(b: BusinessState, amount: number, marine: MarineSim): void {
    b.wasteAccumulator += amount;
    if (b.wasteAccumulator >= 1) {
      const bins = Math.floor(b.wasteAccumulator);
      b.wasteAccumulator -= bins;
      this.wasteBinsGenerated += bins;
      const ww = this.nearestWasteWharf(b.site.x, b.site.y);
      if (ww) marine.addWharfWaste(ww, bins);
    }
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

  // ---- Supply chain handoffs (Wholesale Origin -> Cargo Barge -> Wharf -> Handcart -> Business)

  onBargeLoadedAtOrigin(orders: readonly CargoOrder[]): void {
    for (const o of orders) this.cratesLoadedOnBarges += o.crates;
  }

  /** Called by MarineSim when a cargo barge unloads manifested business orders at a destination wharf. */
  onBargeDeliveredToWharf(wharfId: string, orders: readonly CargoOrder[]): void {
    for (const o of orders) {
      this.cratesArrivedAtWharf += o.crates;
      this.wharfTasks.push({
        orderId: o.id,
        wharfId,
        businessId: o.businessId,
        commodity: o.commodity,
        crates: o.crates,
      });
    }
  }

  /** Reserve next reachable wharf task for a porter walking to the wharf.
   *  Crates remain physically at the wharf (`cratesReservedAtWharf`) until `pickupWharfTask` at the wharf door (F8). */
  claimWharfTask(preferredWharfId?: string, filter?: (task: WharfCrateTask) => boolean): WharfCrateTask | null {
    if (this.wharfTasks.length === 0) return null;
    let idx = -1;
    if (preferredWharfId) {
      idx = this.wharfTasks.findIndex((t) => t.wharfId === preferredWharfId && (!filter || filter(t)));
    }
    if (idx === -1) {
      idx = this.wharfTasks.findIndex((t) => !filter || filter(t));
    }
    if (idx === -1) return null;
    const [task] = this.wharfTasks.splice(idx, 1);
    this.cratesReservedAtWharf += task.crates;
    return task;
  }

  /** Transfer physical custody from wharf staging onto the porter's handcart ONLY at the wharf street node (F8). */
  pickupWharfTask(task: WharfCrateTask): void {
    this.cratesReservedAtWharf -= task.crates;
    this.cratesOnHandcarts += task.crates;
  }

  /** Return an uncompleted wharf or handcart task back to wharf staging cleanly (never losing crates). */
  requeueWharfTask(task: WharfCrateTask, pickedUp = false): void {
    if (pickedUp) this.cratesOnHandcarts -= task.crates;
    else this.cratesReservedAtWharf -= task.crates;
    this.wharfTasks.push(task);
  }

  /** Called ONLY when a handcart porter physically arrives at the business's street node. */
  completePorterDelivery(task: WharfCrateTask): void {
    this.cratesOnHandcarts -= task.crates;
    this.cratesDeliveredToBusiness += task.crates;
    const b = this.byId.get(task.businessId);
    if (b) {
      b.cratesInOrder = Math.max(0, b.cratesInOrder - task.crates);
      const units = task.crates * CONFIG.economy.unitsPerCrate;
      // Order sizing guarantees room without dropping units; expand cap only defensively if ever needed
      b.stockUnits += units;
      b.unitsReceived += units;
      // Capitalize delivered inventory at wholesale unit cost (COGS is recognized on sale!)
      const invCents = units * b.unitCostCents;
      this.post('business_inventory', 'wholesale_payable', invCents);
      const feeCents = toCents(task.crates * CONFIG.economy.porterFeePerCrateEur);
      b.porterFeesCents += feeCents;
      b.porterFeesEur = b.porterFeesCents / 100;
      this.totalPorterIncomeCents += feeCents;
      this.post('business_porter_fees', 'porter_income', feeCents);
      this.syncEur();
    }
  }

  /** Exact crate balance audit against MarineSim queues and cargo barges (100% of barge cargo included). */
  crateConservationAudit(marine: MarineSim): {
    ordered: number;
    pendingHub: number;
    stagedForOrigin: number;
    onBarges: number;
    atWharves: number;
    onHandcarts: number;
    delivered: number;
    marineDelivered: number;
    discrepancy: number;
    marineDiscrepancy: number;
  } {
    const pendingHub = marine.pendingCargo.reduce((s, o) => s + o.crates, 0);
    const stagedForOrigin = marine.vessels.reduce((s, v) => s + v.stagedOrders.reduce((m, o) => m + o.crates, 0), 0);
    const onBarges = marine.vessels.reduce((s, v) => s + v.cargoManifest.reduce((m, o) => m + o.crates, 0), 0);
    const atWharves = this.wharfTasks.reduce((s, t) => s + t.crates, 0) + this.cratesReservedAtWharf;
    const accounted = pendingHub + stagedForOrigin + onBarges + atWharves + this.cratesOnHandcarts + this.cratesDeliveredToBusiness;
    const wharfChain = atWharves + this.cratesOnHandcarts + this.cratesDeliveredToBusiness;
    return {
      ordered: this.cratesOrdered,
      pendingHub,
      stagedForOrigin,
      onBarges,
      atWharves,
      onHandcarts: this.cratesOnHandcarts,
      delivered: this.cratesDeliveredToBusiness,
      marineDelivered: marine.totalCargoCratesDelivered,
      discrepancy: this.cratesOrdered - accounted,
      marineDiscrepancy: marine.totalCargoCratesDelivered - wharfChain,
    };
  }

  /** Exact unit-level inventory conservation across all businesses: opening + received === sold + closing. */
  unitConservationAudit(): {
    opening: number;
    received: number;
    sold: number;
    closing: number;
    discrepancy: number;
  } {
    let opening = 0;
    let received = 0;
    let sold = 0;
    let closing = 0;
    for (const b of this.businesses) {
      if (b.site.kind === 'museum' || b.site.kind === 'hospital') continue;
      opening += b.openingUnits;
      received += b.unitsReceived;
      sold += b.unitsSold;
      closing += b.stockUnits;
    }
    return {
      opening,
      received,
      sold,
      closing,
      discrepancy: opening + received - (sold + closing),
    };
  }

  /** Double-entry trial balance audit in exact integer euro-cents. */
  ledgerAudit(): {
    totalDebitsCents: number;
    totalCreditsCents: number;
    trialBalanceDiscrepancyCents: number;
    treasuryLedgerCents: number;
    treasuryExpectedCents: number;
    treasuryDiscrepancyCents: number;
    inventoryAssetCents: number;
    inventoryExpectedCents: number;
    inventoryDiscrepancyCents: number;
    customerReceiptsCents: number;
  } {
    let totalDebitsCents = 0;
    let totalCreditsCents = 0;
    for (const v of this.debits.values()) totalDebitsCents += v;
    for (const v of this.credits.values()) totalCreditsCents += v;

    const treasuryLedgerCents = this.accountNetCents('municipal_treasury');
    const municipalCredits =
      this.accountCreditsCents('municipal_access_fee_rev') +
      this.accountCreditsCents('municipal_hotel_tax_rev') +
      this.accountCreditsCents('municipal_transit_fare_rev') +
      this.accountCreditsCents('municipal_fine_rev');
    const municipalDebits =
      this.accountDebitsCents('municipal_subsidy_exp') +
      this.accountDebitsCents('municipal_mose_exp') +
      this.accountDebitsCents('municipal_waste_exp') +
      this.accountDebitsCents('municipal_wake_exp');
    const treasuryExpectedCents = this.initialTreasuryCents + municipalCredits - municipalDebits;

    const inventoryAssetCents = this.accountNetCents('business_inventory');
    let inventoryExpectedCents = 0;
    for (const b of this.businesses) {
      if (b.site.kind === 'museum' || b.site.kind === 'hospital') continue;
      inventoryExpectedCents += b.stockUnits * b.unitCostCents;
    }

    return {
      totalDebitsCents,
      totalCreditsCents,
      trialBalanceDiscrepancyCents: totalDebitsCents - totalCreditsCents,
      treasuryLedgerCents,
      treasuryExpectedCents,
      treasuryDiscrepancyCents: treasuryLedgerCents - treasuryExpectedCents,
      inventoryAssetCents,
      inventoryExpectedCents,
      inventoryDiscrepancyCents: inventoryAssetCents - inventoryExpectedCents,
      customerReceiptsCents: this.totalCustomerReceiptsCents,
    };
  }

  /** Advance economic accruals, dynamic pricing and inventory reordering. */
  step(secondsOfDay: number, dt: number, marine: MarineSim, moseTotalCostEur: number): void {
    const hour = secondsOfDay / 3600;

    // Sync incremental MOSE operating expense in exact integer cents
    const moseTargetCents = toCents(moseTotalCostEur);
    const moseDeltaCents = moseTargetCents - this.lastMoseCostCents;
    if (moseDeltaCents > 0) {
      this.lastMoseCostCents = moseTargetCents;
      this.post('municipal_mose_exp', 'municipal_treasury', moseDeltaCents);
      this.moseExpCents += moseDeltaCents;
      this.totalMunicipalExpCents += moseDeltaCents;
    }

    // Continuous ACTV transit operating subsidy in integer cents
    this.subsidyAccCents += ((CONFIG.economy.transitSubsidyPerDayEur * 100) * dt) / CONFIG.daySeconds;
    const subWhole = Math.floor(this.subsidyAccCents);
    if (subWhole > 0) {
      this.subsidyAccCents -= subWhole;
      this.post('municipal_subsidy_exp', 'municipal_treasury', subWhole);
      this.transitSubsidyExpCents += subWhole;
      this.totalMunicipalExpCents += subWhole;
    }

    // Every 60 simulated seconds: accrue business staff wages, rent and dynamic prices
    this.ledgerTimer += dt;
    if (this.ledgerTimer >= 60) {
      const spanS = this.ledgerTimer;
      this.ledgerTimer = 0;
      const hours = spanS / 3600;
      for (const b of this.businesses) {
        const open = this.isOpen(b, hour);
        if (open) {
          const wageCents = toCents(b.staffCount * CONFIG.economy.staffWagePerHourEur * hours);
          b.wagesCents += wageCents;
          b.wagesEur = b.wagesCents / 100;
          this.post('business_wages', 'employee_wages', wageCents);
        }
        const rentMult = SESTIERE_BY_ID.get(b.site.sestiere)?.rentFactor ?? 1;
        const rentCents = toCents(((b.site.capacity * 0.55 * rentMult * spanS) / CONFIG.daySeconds) * 24);
        b.rentCents += rentCents;
        b.rentEur = b.rentCents / 100;
        this.post('business_rent', 'landlords', rentCents);

        // Dynamic hotel & hospitality pricing reacting to occupancy ratio
        const occRatio = (b.site.kind === 'hotel' ? b.occupiedRooms : b.currentCustomers) / Math.max(1, b.site.capacity);
        const priceFactor = b.site.kind === 'hotel' ? 0.85 + Math.min(1.5, occRatio) * 0.45 : 0.94 + Math.min(1.5, occRatio) * 0.16;
        b.currentPriceEur = Math.round(b.basePriceEur * priceFactor * 10) / 10;
      }
    }

    // Every 90 simulated seconds: inspect business inventories and dispatch capacity-safe barge orders
    this.reorderTimer += dt;
    if (this.reorderTimer >= 90) {
      this.reorderTimer = 0;
      for (const b of this.businesses) {
        if (b.site.kind === 'museum' || b.site.kind === 'hospital') continue;
        const effectiveUnits = b.stockUnits + b.cratesInOrder * CONFIG.economy.unitsPerCrate;
        if (effectiveUnits < b.maxStockUnits * 0.45) {
          // Cap strictly at floor(freeCapacity / unitsPerCrate) so ZERO units are ever lost at delivery!
          const freeUnits = Math.max(0, b.maxStockUnits - effectiveUnits);
          const maxFit = Math.floor(freeUnits / CONFIG.economy.unitsPerCrate);
          const crates = Math.min(6, maxFit);
          if (crates >= 1) {
            b.cratesInOrder += crates;
            this.cratesOrdered += crates;
            marine.enqueueCargoOrder(b.commodity, crates, b.site.wharfId, b.site.id);
          }
        }
      }
    }

    this.syncEur();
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
      row.profitEur += (b.revenueCents - b.cogsCents - b.wagesCents - b.rentCents - b.porterFeesCents) / 100;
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
    return (
      (this.totalBusinessRevenueCents +
        this.totalGondolaRevenueCents +
        this.totalTaxiRevenueCents +
        this.transitFareRevenueCents +
        this.totalPorterIncomeCents) /
      100
    );
  }

  checksum(): number {
    let h = (
      Math.imul(this.treasuryCents, 73856093) ^
      Math.imul(this.totalBusinessRevenueCents, 19349663) ^
      Math.imul(this.cratesOrdered, 83492791) ^
      Math.imul(this.cratesDeliveredToBusiness, 2654435761) ^
      Math.imul(
        Math.round(this.accessFeeEur * 100) +
          this.wharfTasks.length * 131 +
          this.cratesReservedAtWharf * 43 +
          this.cratesOnHandcarts * 61 +
          this.totalPostings * 17,
        1597334677,
      )
    ) >>> 0;
    for (let i = 0; i < this.businesses.length; i += 1) {
      const b = this.businesses[i];
      h = (
        Math.imul(
          h ^ (b.stockUnits + b.cratesInOrder * 31 + b.occupiedRooms * 53 + b.revenueCents * 7 + Math.round(b.currentPriceEur * 10) * 19),
          2246822519,
        )
      ) >>> 0;
    }
    return h >>> 0;
  }
}
