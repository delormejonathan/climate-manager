"""Coordinator wiring of a thermostat equipment (observation and take-over)."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

from custom_components.climate_manager.const import ZoneState
from custom_components.climate_manager.coordinator import DelormejClimateCoordinator
from custom_components.climate_manager.plant import Equipment, OperatingMode, Plant
from custom_components.climate_manager.zone import Profile

STATES = {
    "number.sp": "21.0",
    "switch.prog": "on",
    "switch.hol": "off",
    "sensor.room": "20.1",
    "sensor.target": "21.0",
    "alarm.house": "disarmed",
}


def _zone(*profiles, summer=()):
    banks = {"winter": [Profile.from_dict({"mode": "heat", **p}) for p in profiles],
             "summer": [Profile.from_dict({"mode": "cool", **p}) for p in summer]}
    state = SimpleNamespace(state=ZoneState.IDLE, session_manual=False, session_target=None,
                            manually_stopped_profile_name=None)
    return SimpleNamespace(config=SimpleNamespace(profile_banks=banks), state=state)


HOME = {"presence_entity": "alarm.house", "presence_required_state": ["disarmed", "armed_home"]}
AWAY = {"presence_entity": "alarm.house", "presence_required_state": "armed_away"}


def _coord(observe: bool, mode: str | None = "chauffage"):
    eq = Equipment.from_dict({
        "id": "boiler", "name": "Chaudière", "kind": "thermostat", "entity": "number.sp",
        "schedule_entity": "switch.prog", "holiday_entity": "switch.hol",
        "room_sensor": "sensor.room", "target_entity": "sensor.target",
        "heat": True, "cool": False, "zones": ["rdc"],
        "thermostat": {"observe": observe},
    })
    plant = Plant(
        equipments=[eq],
        modes=[OperatingMode(id="chauffage", name="Chauffage", direction="heat", relation="exclusive", equipments=["boiler"])],
        active_mode=mode,
    )
    c = object.__new__(DelormejClimateCoordinator)
    c.hass = SimpleNamespace(states=SimpleNamespace(
        get=lambda e: SimpleNamespace(state=STATES[e], attributes={}) if e in STATES else None
    ))
    c.plant = plant
    c._zones = {"rdc": _zone({"name": "away", "target": 18, **AWAY}, {"name": "day", "target": 21, **HOME})}
    c._thermo_mem, c._thermo_plan, c._thermo_journal = {}, {}, {}
    c._thermo_heartbeat_ts = None
    c.sent = []

    async def apply(cmd):
        c.sent.append(cmd)

    c._apply_command = apply
    c._house_is_absent = lambda: False
    return c, eq


def test_observation_computes_and_logs_but_writes_nothing():
    c, eq = _coord(observe=True)
    asyncio.run(c._drive_thermostat(eq))
    assert c.sent == []
    payload = c._thermostat_payload(eq)
    assert payload["observe"] and payload["wanted"] == 21.0 and payload["reason"] == "day"
    assert payload["schedule_on"] is True and payload["taken_over"] is False
    assert len(payload["journal"]) == 1
    asyncio.run(c._drive_thermostat(eq))
    assert len(c._thermo_journal["boiler"]) == 1  # unchanged plan: no new line


def test_take_over_then_hand_back_on_stop_mode():
    c, eq = _coord(observe=False)
    asyncio.run(c._drive_thermostat(eq))
    assert [(x.data["entity_id"], x.service) for x in c.sent] == [("switch.prog", "turn_off")]
    assert c._thermo_mem["boiler"].taken_over
    STATES["switch.prog"] = "off"
    try:
        c.plant.active_mode = None
        c.sent.clear()
        asyncio.run(c._drive_thermostat(eq))
        assert [(x.data["entity_id"], x.service) for x in c.sent] == [("switch.prog", "turn_on")]
        assert not c._thermo_mem["boiler"].taken_over
    finally:
        STATES["switch.prog"] = "on"


def _stub_save(c):
    async def save():
        c.saved = True

    c._save_runtime_state_if_changed = save


def test_heartbeat_moves_in_five_minute_steps():
    c, eq = _coord(observe=True)
    assert c._thermostat_payload(eq)["heartbeat_ts"] is None
    asyncio.run(c._drive_thermostat(eq))
    hb = c._thermostat_payload(eq)["heartbeat_ts"]
    assert hb is not None and hb % 300 == 0
    assert 0 <= c._thermo_heartbeat_ts - hb < 300


def test_shutdown_hands_the_programme_back_once():
    c, eq = _coord(observe=False)
    _stub_save(c)
    asyncio.run(c._drive_thermostat(eq))
    assert c._thermo_mem["boiler"].taken_over
    STATES["switch.prog"] = "off"
    try:
        c.sent.clear()
        asyncio.run(c.async_release_thermostats())
        assert [(x.data["entity_id"], x.service) for x in c.sent] == [("switch.prog", "turn_on")]
        assert not c._thermo_mem["boiler"].taken_over and c.saved
        c.sent.clear()
        asyncio.run(c.async_release_thermostats())
        assert c.sent == []  # already handed back
    finally:
        STATES["switch.prog"] = "on"


def test_shutdown_in_observation_touches_nothing():
    c, eq = _coord(observe=True)
    _stub_save(c)
    asyncio.run(c._drive_thermostat(eq))
    asyncio.run(c.async_release_thermostats())
    assert c.sent == []


def test_boiler_follows_the_zones_heating_profiles():
    c, eq = _coord(observe=True)
    c._zones = {
        "rdc": _zone({"name": "away", "target": 18, **AWAY}, {"name": "day", "target": 20.5, **HOME},
                     summer=[{"name": "cool", "target": 25}]),
        "up": _zone({"name": "away", "target": 18, **AWAY}, {"name": "warm", "target": 21.5, **HOME}),
        "garage": _zone({"name": "frost", "target": 10}),
    }
    eq.zones = ["rdc", "up", "garage"]
    assert c._thermostat_demand(eq) == (21.5, "warm")  # highest zone wins
    eq.zones = ["rdc"]
    assert c._thermostat_demand(eq) == (20.5, "day")  # only the zones it heats
    STATES["alarm.house"] = "armed_away"
    try:
        assert c._thermostat_demand(eq) == (18, "away")  # empty house: no morning heating
        c._zones["rdc"] = _zone({"name": "day", "target": 21, **HOME})
        assert c._thermostat_demand(eq) == (None, None)  # nothing in force: the floor
        eq.zones = []
        STATES["alarm.house"] = "disarmed"
        assert c._thermostat_demand(eq) == (None, None)  # heats no zone: the floor
    finally:
        STATES["alarm.house"] = "disarmed"


def test_zone_card_controls_steer_the_boiler():
    c, eq = _coord(observe=True)
    c._zones = {
        "rdc": _zone({"name": "day", "target": 21, **HOME}),
        "up": _zone({"name": "day", "target": 20, **HOME}),
    }
    eq.zones = ["rdc", "up"]
    rdc = c._zones["rdc"].state
    rdc.manually_stopped_profile_name = "day"  # « Couper » on RDC
    assert c._thermostat_demand(eq) == (20, "day")
    rdc.manually_stopped_profile_name = None
    rdc.state, rdc.session_manual, rdc.session_target = ZoneState.RUNNING, True, 22.5  # « Forcer » 22.5
    assert c._thermostat_demand(eq) == (22.5, "À la main")


def test_link_lost_is_notified_once_then_its_return():
    from custom_components.climate_manager.coordinator import LINK_ALERT_AFTER_S

    c, eq = _coord(observe=False)
    eq.link_entity = "binary_sensor.signal"
    states = dict(STATES, **{"binary_sensor.signal": "off", "switch.prog": "off"})
    c.hass = SimpleNamespace(
        states=SimpleNamespace(get=lambda e: SimpleNamespace(state=states[e], attributes={}) if e in states else None),
        bus=SimpleNamespace(async_fire=lambda ev, data: c.events.append(ev)),
        services=SimpleNamespace(has_service=lambda d, s: True),
    )
    c.events, c.calls = [], []

    async def call(domain, service, data):
        c.calls.append((domain, service, data))

    c.hass.services.async_call = call
    c._zones["rdc"].config.anomaly_notification_service = "notify.mobile_app_phone"
    asyncio.run(c._drive_thermostat(eq))
    assert c.sent == [] and c.calls == []  # down, but not long enough yet
    c._thermo_mem["boiler"].link_lost_since_ts -= LINK_ALERT_AFTER_S
    asyncio.run(c._drive_thermostat(eq))
    asyncio.run(c._drive_thermostat(eq))
    assert c.events == ["climate_manager_link_lost"]
    assert [(d, s) for d, s, _ in c.calls] == [("persistent_notification", "create"), ("notify", "mobile_app_phone")]
    assert c._thermostat_payload(eq)["link_lost"] is True
    states["binary_sensor.signal"] = "on"
    asyncio.run(c._drive_thermostat(eq))
    assert c.events[-1] == "climate_manager_link_restored"
    assert [(d, s) for d, s, _ in c.calls[-2:]] == [("persistent_notification", "dismiss"), ("notify", "mobile_app_phone")]
    assert any(cmd.data.get("entity_id") == "number.sp" for cmd in c.sent)  # setpoint rewritten


def test_flame_without_heating_pump_is_hot_water():
    c, eq = _coord(observe=False)
    eq.running_entity, eq.heating_entity = "binary_sensor.flame", "sensor.pump"
    states = {}
    c.hass = SimpleNamespace(states=SimpleNamespace(
        get=lambda e: SimpleNamespace(state=states[e], attributes={}) if e in states else None
    ))

    def seen(flame, pump):
        states.update({"binary_sensor.flame": flame, "sensor.pump": pump})
        return c._equipment_running(eq), c._equipment_hot_water(eq)

    assert seen("on", "on") == (True, False)
    assert seen("on", "overrun") == (False, True)
    assert seen("on", "off") == (False, True)
    assert seen("off", "overrun") == (False, False)
    assert seen("on", "unknown") == (True, False)  # not read yet: as before
    eq.heating_entity = None
    assert seen("on", "off") == (True, False)  # not configured: as before
    assert Equipment.from_dict({**eq.to_dict(), "heating_entity": "sensor.pump"}).heating_entity == "sensor.pump"
