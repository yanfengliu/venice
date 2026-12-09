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
  tide: {
    /** Mean baseline lagoon level above ZMPS (metres) on a spring-tide autumn day. */
    meanLevelM: 0.34,
    /** Principal lunar semi-diurnal M2 amplitude (m) and period (s). */
    m2AmpM: 0.32,
    m2PeriodS: 12.4206 * 3600,
    /** Principal solar semi-diurnal S2 amplitude (m) and period (s). */
    s2AmpM: 0.14,
    s2PeriodS: 12.0 * 3600,
    /** Luni-solar diurnal K1 amplitude (m) and period (s). */
    k1AmpM: 0.16,
    k1PeriodS: 23.9345 * 3600,
    /** Phase alignment (s) so morning high tide peaks around ~09:30–10:15. */
    phaseOffsetS: 2.5 * 3600,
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
