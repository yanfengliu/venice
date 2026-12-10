// Single source of tunable simulation parameters for Venice.

export const CONFIG = {
  /** Slow strategic/economic/tide simulation step in seconds (1 Hz). */
  dt: 1.0,
  /** Fast physical movement simulation step in seconds (10 Hz). */
  dtMove: 0.1,
  /** Number of 10 Hz movement sub-steps per 1 Hz strategic second. */
  moveSubsteps: 10,
  /** Length of one simulated day in seconds. */
  daySeconds: 86_400,

  // ---- Water, Tide & MOSE physics ---------------------------------------------------------
  // Every level is in metres above ZMPS (Zero Mareografico di Punta della Salute, 1897), the datum of Venice's tide
  // gauges, forecasts and street heights: Piazza San Marco, the lowest ground in the city, lies at +0.82 m.
  tide: {
    /**
     * Mean sea level the astronomical tide swings about (A0 of the official tables). 0.26 m is the 1999-2008 mean that
     * Venice's official astronomical predictions used from 2010 (Cordella et al. 2011, below). The 2023 tables use
     * 0.33 m, the 2007-2021 mean: with it the spring tides of late September 2023 reach +0.84 to +0.85 m and would wet
     * the Piazza with no surge at all. With 0.26 m no high water of 2023 passes +0.79 m (test/tide.test.ts).
     */
    meanLevelM: 0.26,
    /**
     * The simulation's midnight in the constituents' clock: hours from 1 Jan 2023 00:00 CET to 29 Sep 2023 00:00 CEST
     * (day of year 272, the sun's day in src/shared/sun.ts; the simulation's clock is CEST). That day is a full moon,
     * so the first days bring spring tides, neap tides follow a week later and springs return with the new moon.
     */
    epochHours: 271 * 24 - 1,
    /**
     * The eight harmonic constituents of the astronomical tide at Punta della Salute, each adding
     * `ampM * cos(speedDegPerH * t - phaseDeg)` with `t` in hours from 1 Jan 2023 00:00 CET. The numbers are table 3
     * ("adattamento delle costanti armoniche ... per il 2023": the 2005-2019 constants with that year's nodal
     * corrections) of Comune di Venezia CPSM, ISPRA and CNR-ISMAR, "Previsioni delle altezze di marea per il bacino San
     * Marco ... Valori astronomici 2023". With A0 = 0.33 m they give that volume's September 2023 graph to 1 cm and a
     * few minutes (test/tide.test.ts). The method, and why these eight constituents suffice in the Adriatic, are in
     * M. Cordella, L. Zampato, F. Pastore, A. Tomasin, P. Canestrelli and M. Ferla, "Le tavole annuali di marea per
     * Venezia", Atti dell'Istituto Veneto di Scienze, Lettere ed Arti CLXIX (2010-2011).
     */
    constituents: [
      { name: 'M2', ampM: 0.228, phaseDeg: 168.0, speedDegPerH: 28.9841042 },
      { name: 'S2', ampM: 0.136, phaseDeg: 324.9, speedDegPerH: 30.0 },
      { name: 'N2', ampM: 0.037, phaseDeg: 254.0, speedDegPerH: 28.4397295 },
      { name: 'K2', ampM: 0.052, phaseDeg: 126.6, speedDegPerH: 30.0821373 },
      { name: 'K1', ampM: 0.19, phaseDeg: 84.3, speedDegPerH: 15.0410686 },
      { name: 'O1', ampM: 0.06, phaseDeg: 298.4, speedDegPerH: 13.9430356 },
      { name: 'P1', ampM: 0.053, phaseDeg: 98.5, speedDegPerH: 14.9589314 },
      { name: 'S1', ampM: 0.015, phaseDeg: 268.4, speedDegPerH: 15.000002 },
    ],
    /** Maximum meteorological surge added by Scirocco storm or Acqua Alta preset (m). */
    sciroccoSurgeM: 0.42,
    acquaAltaSurgeM: 0.62,
    /** Bora wind pushes lagoon down slightly at the city edge while raising wave chop. */
    boraSurgeM: -0.14,
    /** Automatic MOSE floodgate activation threshold (metres above ZMPS). */
    moseAutoThresholdM: 1.10,
    /** Maximum lagoon level maintained inside Venice when MOSE barriers are raised (m). */
    moseCapM: 0.88,
    /** Time (s) for MOSE barriers to inflate/raise or lower smoothly. */
    moseTransitionS: 900,
    /** Tide level at which passerelle walkways deploy across San Marco and low riva (m). */
    passerelleThresholdM: 0.85,
    /** Peak tidal current speed in Grand/Giudecca channels during max dh/dt (m/s). */
    maxCurrentMs: 0.72,
    /** Hourly MOSE barrier operating cost (EUR/hour when raised). */
    moseOperatingCostPerHourEur: 4_200,
  },

  // ---- Marine vessels & hydrodynamics -----------------------------------------------------
  marine: {
    /** Minimum horizontal bow-to-stern clearance between vessels on same lane (m). */
    safeSpacingM: 14,
    /** Wide canal lane lateral offset as fraction of half-width. */
    laneOffsetFraction: 0.42,
    /** Vertical bridge safety margin (m). */
    bridgeSafetyMarginM: 0.15,
    /** Piers at the end of a long two-way approach across open water (San Zaccaria's 143.5 m from the Bacino junction)
     *  whose vaporetti take their berth on that approach, 42 m short of the pier, and wait beside it while the berth is
     *  full, instead of taking the berth before the junction at the approach's foot and waiting in or before that junction. */
    approachBerthPiers: ['san-zaccaria'],
    /** Seconds a craft at the mouth of a single-direction rio yields to a parked craft that can only depart through the
     *  junction zone or rio lock it holds before it hands both over and waits at the mouth as a rio waiter. */
    rioMouthHandOverYieldS: 6,
    /** Vessel class specifications. */
    classes: {
      vaporetto: {
        lengthM: 23.8,
        beamM: 4.2,
        airDraftM: 3.1,
        massKg: 34_000,
        maxSpeedMs: 5.4,
        accelMs2: 0.45,
        capacity: 180,
        wakeFactor: 1.35,
        dwellSeconds: 32,
        fareEur: 9.5,
        residentFareEur: 1.5,
      },
      gondola: {
        lengthM: 10.8,
        beamM: 1.4,
        airDraftM: 1.55,
        massKg: 650,
        maxSpeedMs: 2.05,
        accelMs2: 0.45,
        capacity: 5,
        wakeFactor: 0.08,
        dwellSeconds: 45,
        dayFareEur: 90,
        nightFareEur: 110,
      },
      traghetto: {
        lengthM: 11.5,
        beamM: 1.7,
        airDraftM: 1.65,
        massKg: 850,
        maxSpeedMs: 1.45,
        accelMs2: 0.4,
        capacity: 12,
        wakeFactor: 0.1,
        dwellSeconds: 35,
        fareEur: 2.0,
      },
      waterTaxi: {
        lengthM: 9.2,
        beamM: 2.3,
        airDraftM: 1.85,
        massKg: 3_600,
        maxSpeedMs: 7.2,
        accelMs2: 0.9,
        capacity: 8,
        wakeFactor: 1.65,
        dwellSeconds: 40,
        baseFareEur: 65,
      },
      cargoBarge: {
        lengthM: 14.5,
        beamM: 3.4,
        airDraftM: 2.35,
        massKg: 18_500,
        maxSpeedMs: 3.6,
        accelMs2: 0.32,
        capacityCrates: 24,
        wakeFactor: 1.15,
        unloadSecondsPerCrate: 14,
      },
      wasteBarge: {
        lengthM: 13.5,
        beamM: 3.2,
        airDraftM: 2.3,
        massKg: 16_000,
        maxSpeedMs: 3.2,
        accelMs2: 0.3,
        capacityBins: 30,
        wakeFactor: 1.05,
        loadSecondsPerBin: 16,
      },
      emergency: {
        lengthM: 9.6,
        beamM: 2.5,
        airDraftM: 2.1,
        massKg: 4_200,
        maxSpeedMs: 8.0,
        accelMs2: 1.15,
        capacity: 4,
        wakeFactor: 1.5,
      },
    },
    /** Wake speed excess fine (EUR) when anti-wake enforcement catches a speeding craft. */
    speedFineEur: 320,
    /** Heritage foundation erosion cost (EUR per unit of excess wake energy). */
    wakeErosionCostEur: 1.4,
    /**
     * Wake (moto ondoso) of a hull moving through the water at speed V, by its length Froude number F = V / sqrt(g L)
     * (src/sim/marine/physics.ts, wakeIntensityFor). The height of a ship's wake grows as (V^2 / g) (F - 0.1)^2
     * (Kriebel & Seelig 2005, empirical model for ship-generated waves, with beta about 9 for slender hulls and
     * the shallow-water term left out), and its length as 2 pi V^2 / g, so its steepness depends on F alone and
     * reaches the breaking steepness of 1/7, where the V turns white, near F = 0.42, close to hull speed. The wake's
     * strength is the square of its steepness as a share of that, ((F - 0.1) / (0.42 - 0.1))^4 capped at 1: at the
     * Grand Canal's 1.95 m/s a vaporetto (F 0.13) and a cargo barge (F 0.16) leave nothing to see, at the Giudecca's
     * 3.1 m/s a barge (F 0.26) leaves a faint ripple (0.07), and a water taxi at 4.3 m/s (F 0.45) a white wake.
     */
    wake: {
      /** Froude number below which a hull makes no wake worth drawing (Kriebel & Seelig's 0.1). */
      onsetFroude: 0.1,
      /** Froude number at which the wake's waves break white: strength 1. */
      breakingFroude: 0.42,
      /** Rowed craft leave no wake: oars drive no propeller wash, and at rowing speed (F about 0.13) the hull's own waves are too low to see. */
      rowedClasses: ['gondola', 'traghetto'],
    },
  },

  // ---- Pedestrians & human behavior -------------------------------------------------------
  people: {
    /** Active resident/commuter base population in the simulation. */
    residents: 620,
    /** Active overnight hotel guests at morning start. */
    overnightGuests: 420,
    /** Target daily day-tripper wave arriving via Santa Lucia, Piazzale Roma and ferries. */
    dailyDayTrippers: 1_100,
    /** Number of dedicated handcart porters (facchini) servicing logistics wharves. */
    porters: 48,
    /** A porter with nothing to carry waits out of doors only in these hours of the day; outside them they wait
     *  indoors by their wharf, still on call. */
    porterDayStartH: 5.5,
    porterDayEndH: 20,
    /** Free-flow walking speeds (m/s): the middle of each kind of walker. Each person walks at their own pace
     *  about it (`paceSpread`), as a crowd does; residents walk briskly, visitors stroll and stop to look. */
    walkSpeedResidentMs: 1.38,
    walkSpeedTouristMs: 1.12,
    walkSpeedPorterMs: 1.08,
    /** Spread of a person's own pace about the middle of their kind (standard deviation, share of the middle). */
    paceSpread: { resident: 0.1, visitor: 0.13, porter: 0.05 },
    /** The slowest and fastest own pace, as shares of the middle of the kind (the fastest resident, 1.66 m/s, still
     *  moves under the 0.20 m a 0.1 s step allows with a sideways drift added). */
    paceClamp: { min: 0.72, max: 1.2 },
    /** Spread of body size about the model's (standard deviation, share), and its smallest and largest. */
    statureSpread: 0.035,
    statureRange: { min: 0.93, max: 1.07 },
    /** How fast a walker turns to face a new way (rad/s); a person turning further than `slowTurnRad` slows to turn. */
    turnRateRadS: 1.5 * Math.PI,
    slowTurnRad: Math.PI / 3,
    /** A person walks to or from a standing place off the walking line at this share of their pace. */
    spotPaceShare: 0.75,
    /** Walkers keep to their own side of a street, up to `laneMaxOffsetM` off its middle line and `laneWallClearM`
     *  short of its edge (and never closer than `laneBodyClearM` to a wall or the water where the middle line is on
     *  open paving), drifting sideways no faster than `laneShiftMs`; they come in to the middle on bridges, steps and
     *  passerelle and at the end of a walk, starting `laneLookaheadM` before. */
    laneMaxOffsetM: 0.9,
    laneWallClearM: 0.5,
    laneBodyClearM: 0.25,
    laneShiftMs: 0.25,
    laneLookaheadM: 6.5,
    /** On a bridge's steps people slow where it is steep, keeping their climb (or descent) to about `stairClimbMs`
     *  of height a second, but never below `stairMinPaceShare` of their pace (the arch is vertical at its very foot). */
    stairClimbMs: 0.6,
    stairMinPaceShare: 0.35,
    /** A stop shorter than this is spent where the walk ended rather than at a standing place (s). */
    shortStopS: 8,
    /** How strongly visitors and residents are drawn to each named place when they go out to a campo. Visitors
     *  crowd the sights (San Marco, the Rialto, the Riva); residents keep to their own campi, nearer ones more. */
    campoAppeal: {
      visitor: {
        'piazza-san-marco': 34,
        'campo-san-bartolomeo': 14,
        'riva-schiavoni': 12,
        'campo-santo-stefano': 6,
        'campo-frari': 5,
        'zattere': 4,
        'campo-san-polo': 4,
        'campo-santa-margherita': 3,
        'campo-zanipolo': 3,
        'campo-ghetto': 2,
        'campo-san-giacomo-orio': 1.5,
        'via-garibaldi': 1,
      } as Readonly<Record<string, number>>,
      resident: {
        'campo-santa-margherita': 6,
        'campo-san-giacomo-orio': 5,
        'via-garibaldi': 5,
        'campo-san-polo': 4,
        'campo-zanipolo': 3,
        'campo-ghetto': 3,
        'campo-santo-stefano': 3,
        'zattere': 3,
        'campo-san-bartolomeo': 3,
        'campo-frari': 2,
        'riva-schiavoni': 1.5,
        'piazza-san-marco': 1,
      } as Readonly<Record<string, number>>,
      /** A resident's appeal for a campo falls by a factor e for every this many metres between home and it. */
      residentReachM: 700,
    },
    /** Speed multiplier when a porter climbs a stepped Venetian bridge with a loaded cart. */
    porterBridgeFactor: 0.52,
    /** Speed multiplier when wading through shallow Acqua Alta without passerelle. */
    floodWadeFactor: 0.48,
    /** Pedestrian density threshold (people / m^2) above which bridges and calli slow down. */
    crowdSlowDensity: 0.55,
    crowdJamDensity: 2.4,
    /** Maximum active agents in the simulation at once. */
    maxAgents: 2_600,
  },

  // ---- Venetian economy & logistics -------------------------------------------------------
  economy: {
    /** Default Venetian Day-Tripper Access Fee (Contributo di Accesso, EUR). */
    defaultAccessFeeEur: 5,
    /** Elasticity of day-tripper arrivals to access fee changes. */
    accessFeeElasticity: 0.022,
    /** Overnight municipal tourist tax per occupied hotel room-night (EUR). */
    hotelCityTaxEur: 4.5,
    /** Wholesale cost per cargo crate by commodity (EUR). */
    crateCostEur: {
      fresh: 42,
      beverage: 58,
      retail: 74,
      hotel: 36,
    },
    /** Servings or retail units yielded by one cargo crate (divides every crateCostEur into exact euro-cents). */
    unitsPerCrate: 20,
    /** Reorder threshold as fraction of business stock capacity. */
    reorderFraction: 0.35,
    /** Average hourly wage per staff member (EUR/h). */
    staffWagePerHourEur: 16.5,
    /** Porter delivery fee per crate (EUR). */
    porterFeePerCrateEur: 6.5,
    /** Municipal waste disposal cost per bin hauled to Tronchetto (EUR). */
    wasteCostPerBinEur: 24,
    /** Daily base municipal vaporetto operating subsidy (EUR/day). */
    transitSubsidyPerDayEur: 48_000,
    /** Starting municipal treasury (EUR). */
    initialTreasuryEur: 250_000,
  },
} as const;
