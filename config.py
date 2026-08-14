"""
Central configuration for the waste collection dispatch pipeline.

Every tunable constant lives here so behavior can be adjusted without
touching the dispatch logic itself.
"""

import datetime as dt
from dataclasses import dataclass, field


@dataclass(frozen=True)
class Config:
    # Confirmed request-export names that refer to an existing master site.
    # Keys and values are normalized lowercase names.
    COLLECTION_POINT_NAME_ALIASES: dict[str, str] = field(default_factory=lambda: {
        "nilambur municipality": "nilambur muncipality",
        "aster mims - default": "aster mims",
        "calicut inteernational airport - default": "airport calicut",
        "konari mrf - cp": "konari mrf",
        "manohar hospital - default": "manohar hospital",
        "parco hospital - default": "parco hospital vadakara",
        "thalakulathoor": "thalakulathur",
        "tirur government district hospital - default": "tirur government hospital",
    })

    # Distinct collection points that share location/operating details with
    # an existing master row. Unlike aliases, their request names are kept so
    # they remain separate stops and are never aggregated as the same CP.
    COLLECTION_POINT_LOCATION_TEMPLATES: dict[str, str] = field(default_factory=lambda: {
        "nit - default": "nit calicut",
        "parappanangadi": "parappanangadi mcf",
        "thirunavaya gp": "thirunnavaya mcf",
        "atholi - cp": "atholi gp",
        "salkara chelavoor - default": "salkara chelavoor",
        "ponmala - cp": "ponmala mcf",
        "anakkayam - cp": "anakkayam mcf",
        "azhiyoor h.ks - cp": "azhiyur gp",
        "azhiyur - cp": "azhiyur gp",
        "edappatta - cp": "edappatta mcf",
        "edavanna - cp": "edavanna mcf",
        "karuvarakund gp": "karuvarakkundu mcf",
        "kavanoor h.k.s mcf": "kavanur mcf",
        "keezhattur gp": "keezhattur mcf",
        "keezhuparambu - cp": "keezhuparamb mcf",
        "kuruva h.k.s mcf": "kuruva mcf",
        "kuzhimanna gp": "kuzhimanna mcf",
        "mampad - cp": "mampad mcf",
        "mangalam gp": "mangalam mcf",
        "melattur gp": "melattur mcf",
        "moodadi - cp": "moodadi",
        "muthuvallur gp": "muthuvallur mcf",
        "nadapuram - cp": "nadapuram gp",
        "naduvannur - cp": "naduvannur gp",
        "pulpatta gp": "pulppatta mcf",
        "ramanattukara.": "ramanattukara mcf",
        "urangattiri gp": "urngattiri mcf",
        "valayam h.k.s - cp": "valayam - cp",
        "vanimmel - cp": "vanimmel",
        "vattomkulam - cp": "vattakulam mcf",
        "vettom gp": "vettom mcf",
        "vettom h.k.s - cp": "vettom hks mcf",
        "wandoor": "wandoor - cp",
    })

    # --- District vs. distance override (Section 4.5 of the constraint doc) ---
    DISTRICT_OVERRIDE_THRESHOLD_KM: float = 5.0

    # Only these geographically adjacent districts may lend vehicles to
    # one another. This prevents a distant fallback such as Ernakulam ->
    # Kozhikode merely because the home district has no eligible vehicle.
    # Names are normalized by dispatch_loop before comparison.
    NEIGHBORING_DISTRICTS: dict[str, tuple[str, ...]] = field(default_factory=lambda: {
        "thiruvananthapuram": ("kollam",),
        "kollam": ("thiruvananthapuram", "alappuzha", "pathanamthitta"),
        "pathanamthitta": ("kollam", "alappuzha", "kottayam", "idukki"),
        "alappuzha": ("kollam", "pathanamthitta", "kottayam", "ernakulam"),
        "kottayam": ("pathanamthitta", "alappuzha", "ernakulam", "idukki"),
        "idukki": ("pathanamthitta", "kottayam", "ernakulam", "thrissur"),
        "ernakulam": ("alappuzha", "kottayam", "idukki", "thrissur"),
        "thrissur": ("ernakulam", "idukki", "palakkad", "malappuram"),
        "palakkad": ("thrissur", "malappuram"),
        "malappuram": ("thrissur", "palakkad", "kozhikode", "wayanad"),
        "kozhikode": ("malappuram", "wayanad", "kannur"),
        "wayanad": ("malappuram", "kozhikode", "kannur"),
        "kannur": ("kozhikode", "wayanad", "kasaragod"),
        "kasaragod": ("kannur",),
    })

    # Facility assignment is strictly home-first. An alternative facility is
    # considered only when the vehicle's home facility is not feasible.

    # --- District constraint toggle (Section 4.5 / 4.6 of the constraint doc) ---
    # When True, vehicle search for both LSG and B2B assignment is scoped to
    # the site's home district first (with the >5km-closer neighboring
    # district override above). When False, every vehicle in the fleet is
    # searched regardless of district.
    ENABLE_DISTRICT_CONSTRAINTS: bool = True

    # --- Vehicle workload balancing ---
    # Eligible vehicles whose accumulated trip time is within this many
    # minutes of the least-worked eligible vehicle remain in consideration.
    # The normal B2B distance / LSG capacity-fit rule then breaks the tie.
    FAIRNESS_WORKLOAD_TOLERANCE_MIN: float = 60.0

    # --- Vehicle overload tolerance ---
    # Every vehicle may carry up to 10% above its stated capacity.
    VEHICLE_CAPACITY_TOLERANCE_PCT: float = 0.10

    # Four-wheel and six-wheel vehicles use absolute operational limits
    # instead of the general percentage tolerance. Legacy "van" and "truck"
    # labels remain accepted for older files and tests.
    VAN_TYPE_KEYWORD: str = "4 wheel"
    VAN_CAPACITY_LIMIT_KG: float = 2500.0
    TRUCK_TYPE_KEYWORD: str = "6 wheel"
    TRUCK_CAPACITY_LIMIT_KG: float = 5000.0
    VAN_COST_PER_KM_INR: float = 8.0
    TRUCK_COST_PER_KM_INR: float = 17.0
    OTHER_VEHICLE_COST_PER_KM_INR: float = 8.0

    def is_van_type(self, vehicle_type: str) -> bool:
        normalized = " ".join((vehicle_type or "").casefold().split())
        return normalized == self.VAN_TYPE_KEYWORD or "van" in normalized

    def is_truck_type(self, vehicle_type: str) -> bool:
        normalized = " ".join((vehicle_type or "").casefold().split())
        return normalized == self.TRUCK_TYPE_KEYWORD or "truck" in normalized

    def permitted_vehicle_capacity(
        self,
        vehicle_type: str,
        stated_capacity: float,
    ) -> float:
        if self.is_van_type(vehicle_type):
            return self.VAN_CAPACITY_LIMIT_KG
        if self.is_truck_type(vehicle_type):
            return self.TRUCK_CAPACITY_LIMIT_KG
        return stated_capacity * (1 + self.VEHICLE_CAPACITY_TOLERANCE_PCT)

    def vehicle_cost_per_km(self, vehicle_type: str) -> float:
        if self.is_van_type(vehicle_type):
            return self.VAN_COST_PER_KM_INR
        if self.is_truck_type(vehicle_type):
            return self.TRUCK_COST_PER_KM_INR
        return self.OTHER_VEHICLE_COST_PER_KM_INR

    # LSG is always a dedicated single-stop trip, so avoid assigning a much
    # larger vehicle whose stated capacity would be poorly utilized.
    LSG_MIN_CAPACITY_UTILIZATION: float = 0.95

    # Operational limits for B2B collection routes. Automatic B2B dispatches
    # must fill at least 80% of the applicable route-load ceiling.
    B2B_MIN_ROUTE_UTILIZATION: float = 0.80
    B2B_4W_MAX_ROUTE_LOAD_KG: float = 1000.0
    # Provisional six-wheel ceiling, scaled 2x from the four-wheel ceiling using
    # the configured 5,000 kg vs 2,500 kg permitted-capacity ratio.
    B2B_6W_MAX_ROUTE_LOAD_KG: float = 2000.0

    # Temporary quantity-unit inference for the current request export, which
    # does not identify whether a B2B quantity is kilograms or bags. Values
    # below 90 are bags; capacity planning uses the conservative upper weight.
    # Remove this inference once the export supplies an explicit unit column.
    B2B_BAG_INFERENCE_THRESHOLD: float = 90.0
    B2B_BAG_MIN_WEIGHT_KG: float = 6.0
    B2B_BAG_MAX_WEIGHT_KG: float = 7.0
    # Compatibility ceiling retained for the older cluster-capacity helper.
    # The current automatic planner uses the stricter operational ceiling above.
    B2B_6W_LEGACY_ROUTE_LOAD_KG: float = 4000.0
    # An internal-transfer load that meets the normal qualifying-trip
    # utilization is dispatched as its own one-stop trip.
    INTERNAL_TRANSFER_TYPE: str = "internal_transfer"
    INTERNAL_TRANSFER_DEDICATED_TRIP_MIN_UTILIZATION: float = 0.80
    # Same-material B2B requests within one pickup district are optimized
    # together without a hard route-distance limit. Distance still affects
    # route ordering, vehicle cost, and long-trip warnings.

    # Flag unusually long complete trips (including the final empty return
    # to the vehicle's home facility) for dispatcher review.
    LONG_TRIP_WARNING_KM: float = 100.0

    # --- Weight-based loading and unloading time ---
    # Loading takes 90 minutes per 2,000 kg and physical unloading takes
    # 45 minutes per 2,000 kg. Both rates scale proportionally by weight.
    LOADING_RATE_MIN_PER_2000KG: float = 90.0
    UNLOADING_RATE_MIN_PER_2000KG: float = 45.0

    def loading_minutes(self, load_kg: float) -> float:
        return max(0.0, load_kg) / 2000.0 * self.LOADING_RATE_MIN_PER_2000KG

    def unloading_minutes(self, load_kg: float) -> float:
        return (
            max(0.0, load_kg)
            / 2000.0
            * self.UNLOADING_RATE_MIN_PER_2000KG
        )

    # Maintained-fleet vehicles take this break after completing each
    # disposal. The facility bay is released at unload end; only the
    # vehicle's next-available time is delayed.
    POST_DISPOSAL_BREAK_MIN: int = 15

    # A facility may accept up to 5% above its effective daily capacity as
    # an explicitly flagged operational exception. Loads above this ceiling
    # remain infeasible.
    FACILITY_CAPACITY_TOLERANCE_PCT: float = 0.05

    # A loaded vehicle that reaches its HOME facility by closing/shift end
    # may finish unloading shortly afterwards. This is deliberately bounded
    # so a low-throughput facility cannot create a next-day queue.
    MAX_AFTER_HOURS_HOME_UNLOAD_MIN: int = 60

    # Beyond this wait, retry another facility/vehicle rather than accepting
    # an operationally unusable all-day queue.
    MAX_FACILITY_QUEUE_WAIT_MIN: int = 120

    # --- Retry cap for unresolved sites/clusters (district fleet only) ---
    MAX_RETRIES: int = 100
    B2B_MAX_ALTERNATIVE_VEHICLES: int = 2
    B2B_MAX_ALTERNATIVE_FACILITIES: int = 2

    # --- Fallback behavior ---
    # External fleet is NOT auto-selected. If no district vehicle qualifies
    # for a site or cluster, it's flagged in manual_review.xlsx for a human
    # to arrange (contracted external vehicles require a real booking
    # decision, not something the algorithm should assume is always
    # instantly available).
    AUTOMATE_EXTERNAL_FLEET: bool = False

    # A vehicle is treated as part of the external contracted fleet if this
    # keyword appears (case-insensitive) in its `vehicle_type` column.
    EXTERNAL_FLEET_TYPE_KEYWORD: str = "external"

    # FTPs are collected by vehicles that are outside the maintained fleet.
    # Their loads still need disposal appointments because they consume MRF
    # daily capacity, hourly throughput, and an unloading bay.
    FTP_EXTERNAL_DISPOSAL_ENABLED: bool = True
    FTP_NAME_SUFFIX: str = "FTP"
    FTP_VIRTUAL_VEHICLE_NUMBER: str = "EXTERNAL-FTP"

    # --- Data columns that are NOT yet present in the master collection-points
    # file (collectionpoint1_final.xlsx has no waste_type or expected_kg
    # column). Real demand now comes from the daily collection-requests file
    # instead (see data_loader.load_collection_requests) -- these are only
    # used as an Open/Close fallback for a brand-new site whose request row
    # doesn't specify hours.
    DEFAULT_WASTE_TYPE: str = "MIXED"
    DEFAULT_EXPECTED_KG_LSG: float = 2000.0
    DEFAULT_EXPECTED_KG_B2B: float = 400.0
    DEFAULT_EXPECTED_KG_OTHER: float = 300.0
    DEFAULT_OPEN_TIME: dt.time = dt.time(8, 0)
    DEFAULT_CLOSE_TIME: dt.time = dt.time(18, 0)

    # --- PyVRP sequencing ---
    PYVRP_MAX_RUNTIME_SECONDS: float = 0.25

    # --- Reporting (summary_writer.py) ---
    COST_PER_KM_INR: float = 8.0


CFG = Config()
