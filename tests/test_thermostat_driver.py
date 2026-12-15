"""Thermostat driver: one steady setpoint from time plan and presence."""

from custom_components.climate_manager.drivers.thermostat import (
    FLOOR,
    HOLIDAY,
    MANUAL,
    STANDBY,
    ThermostatDriver,
    ThermostatEntities,
    ThermostatMemory,
    ThermostatReading,
    ThermostatSettings,
)

E = ThermostatEntities(
    setpoint="number.sp", schedule="switch.prog", holiday="switch.hol",
    holiday_setpoint="number.hol_sp", room_sensor="sensor.room",
)
T0 = 1_000_000.0


def hm(h, m=0):
    return h * 60 + m


DAY, NIGHT, AWAY = "Présent", "Nuit", "Absent"  # zone heating profiles used below


def zones_demand(now_min, absent):
    """Stand-in for the zones' heating profiles (the coordinator picks them)."""
    if absent:
        return 18.5, AWAY
    if now_min >= hm(22, 30) or now_min < hm(6):
        return 19.0, NIGHT
    return 21.0, DAY


def reading(now_min, *, ts=T0, absent=False, room=20.0, setpoint=21.0, schedule_on=False,
            holiday_on=False, target=None, demand=...):
    value, name = zones_demand(now_min, absent) if demand is ... else (demand, None)
    return ThermostatReading(
        now_ts=ts, now_min=now_min, absent=absent, room=room, setpoint=setpoint,
        schedule_on=schedule_on, holiday_on=holiday_on, holiday_setpoint=10.0, target_in_force=target,
        demand=value, demand_name=name,
    )


def live(**kw):
    return ThermostatSettings(observe=False, **kw)


def test_setpoint_is_the_zone_profile_target():
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    assert d.plan(E, s, reading(hm(14)), m).reason == DAY
    p = d.plan(E, s, reading(hm(23), room=19.0), m)
    assert (p.reason, p.wanted) == (NIGHT, 19.0)


def test_no_profile_in_force_gives_the_floor():
    d, m = ThermostatDriver(), ThermostatMemory()
    p = d.plan(E, live(floor=16.0), reading(hm(9), demand=None), m)
    assert (p.reason, p.wanted) == (FLOOR, 16.0)


def test_floor():
    d, m = ThermostatDriver(), ThermostatMemory()
    p = d.plan(E, live(floor=17.0), reading(hm(2), room=17.0, setpoint=17.0, demand=15.0), m)
    assert p.wanted == 17.0


def test_no_preheat_the_setpoint_moves_when_the_profile_does():
    d, s = ThermostatDriver(), live()  # night until 06:00, then day
    # Even with a slow learnt rate and a cold room, the day setpoint waits for 06:00.
    m = ThermostatMemory(heat_rate=0.3)
    for t in (hm(3, 0), hm(4, 56), hm(5, 59)):
        p = d.plan(E, s, reading(t, room=18.0, setpoint=19.0), m)
        assert (p.reason, p.wanted) == (NIGHT, 19.0)
    p = d.plan(E, s, reading(hm(6, 0), room=18.0, setpoint=19.0), m)
    assert (p.reason, p.wanted) == (DAY, 21.0)


def test_writes_only_on_change_and_not_too_often():
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    p = d.plan(E, s, reading(hm(14), setpoint=21.0), m)
    assert p.commands == []
    p = d.plan(E, s, reading(hm(23), ts=T0, setpoint=21.0), m)
    assert [(c.service, c.data["value"]) for c in p.commands] == [("set_value", 19.0)]
    # Back to day 5 min later (clock jump): too soon, nothing written.
    p = d.plan(E, s, reading(hm(14), ts=T0 + 300, setpoint=19.0), m)
    assert p.commands == [] and p.blocked_until_ts == T0 + 15 * 60
    p = d.plan(E, s, reading(hm(14), ts=T0 + 16 * 60, setpoint=19.0), m)
    assert [c.data["value"] for c in p.commands] == [21.0]


def test_observe_writes_nothing():
    d, m = ThermostatDriver(), ThermostatMemory()
    p = d.plan(E, ThermostatSettings(), reading(hm(23), setpoint=21.0, schedule_on=True), m)
    assert (p.wanted, p.commands, p.take_over) == (19.0, [], False)


def test_take_over_switches_the_programme_off():
    d, m = ThermostatDriver(), ThermostatMemory()
    p = d.plan(E, live(), reading(hm(14), setpoint=21.0, schedule_on=True), m)
    assert p.take_over and [(c.domain, c.service) for c in p.commands] == [("switch", "turn_off")]


def test_unknown_programme_is_switched_off_blind_then_retried():
    # HA restarted: the programme was handed back on stop, its state is not read yet.
    d, m = ThermostatDriver(), ThermostatMemory()
    p = d.plan(E, live(), reading(hm(14), setpoint=21.0, schedule_on=None), m)
    assert p.take_over and [(c.domain, c.service) for c in p.commands] == [("switch", "turn_off")]
    p = d.plan(E, live(), reading(hm(14), ts=T0 + 60, setpoint=21.0, schedule_on=None), m)
    assert p.commands == []
    p = d.plan(E, live(), reading(hm(14), ts=T0 + 600, setpoint=21.0, schedule_on=None), m)
    assert [(c.domain, c.service) for c in p.commands] == [("switch", "turn_off")]
    d.plan(E, live(), reading(hm(14), ts=T0 + 700, setpoint=21.0, schedule_on=False), m)
    assert m.schedule_off_ts is None


def test_unknown_programme_in_observation_writes_nothing():
    d, m = ThermostatDriver(), ThermostatMemory()
    p = d.plan(E, ThermostatSettings(), reading(hm(14), setpoint=21.0, schedule_on=None), m)
    assert p.commands == []


def test_hand_setting_is_respected_then_resumed():
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    d.plan(E, s, reading(hm(14), ts=T0, setpoint=21.0), m)
    p = d.plan(E, s, reading(hm(14, 1), ts=T0 + 3600, setpoint=22.5), m)
    assert (p.reason, p.wanted, p.commands) == (MANUAL, 22.5, [])
    p = d.plan(E, s, reading(hm(17), ts=T0 + 3600 + 3 * 3600 + 1, setpoint=22.5), m)
    assert p.reason == DAY and [c.data["value"] for c in p.commands] == [21.0]


def test_own_write_echo_is_not_a_hand_setting():
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    d.plan(E, s, reading(hm(23), ts=T0, setpoint=21.0), m)  # writes 19
    p = d.plan(E, s, reading(hm(23, 1), ts=T0 + 60, setpoint=19.0), m)
    assert p.reason == NIGHT


def test_long_absence_goes_to_holiday_and_back():
    d, s, m = ThermostatDriver(), live(), ThermostatMemory(absent_since_ts=T0 - 25 * 3600)
    p = d.plan(E, s, reading(hm(14), absent=True, setpoint=18.5), m)
    assert p.reason == HOLIDAY and p.wanted == 16.0
    assert [(c.data["entity_id"], c.service) for c in p.commands] == [
        ("number.hol_sp", "set_value"), ("switch.hol", "turn_on"),
    ]
    p = d.plan(E, s, reading(hm(18), ts=T0 + 60, absent=False, setpoint=18.5, holiday_on=True), m)
    services = [(c.data["entity_id"], c.service) for c in p.commands]
    assert ("switch.hol", "turn_off") in services and ("number.sp", "set_value") in services


def test_standby_keeps_the_boiler_low():
    d, m = ThermostatDriver(), ThermostatMemory()
    p = d.plan(E, live(), reading(hm(14), setpoint=21.0), m, role=STANDBY)
    assert (p.reason, p.wanted) == (STANDBY, 17.0)  # the floor


def test_heat_rate_learnt_on_a_real_rise():
    d, s, m = ThermostatDriver(), ThermostatSettings(), ThermostatMemory()
    d.plan(E, s, reading(hm(7), ts=T0, room=19.0, target=21.0), m)
    assert m.rise_start_ts == T0
    d.plan(E, s, reading(hm(8), ts=T0 + 3600, room=20.0, target=21.0), m)
    d.plan(E, s, reading(hm(9), ts=T0 + 2 * 3600, room=20.9, target=21.0), m)
    assert m.heat_rate == 0.95 and m.heat_rate_samples == 1 and m.rise_start_ts is None
    # A rise cut short by the target going down is not measured.
    d.plan(E, s, reading(hm(17), ts=T0 + 9 * 3600, room=19.5, target=21.0), m)
    d.plan(E, s, reading(hm(17, 30), ts=T0 + 9.5 * 3600, room=19.8, target=19.0), m)
    assert m.heat_rate_samples == 1 and m.rise_start_ts is None


def test_settings_round_trip_and_bounds():
    s = ThermostatSettings.from_dict({"floor": 40, "holiday_setpoint": 2, "observe": False})
    assert (s.floor, s.holiday_setpoint, s.observe) == (22, 5, False)
    assert ThermostatSettings.from_dict(s.to_dict()) == s
    assert ThermostatMemory.from_dict({"heat_rate": 1.4, "junk": 1}).heat_rate == 1.4


def test_settings_saved_with_their_own_plan_load_without_it():
    s = ThermostatSettings.from_dict({"comfort": 21.5, "night": 18.5, "periods": [{"name": "x"}],
                                      "preheat_max_min": 120, "floor": 16.5})
    assert s.floor == 16.5 and set(s.to_dict()) == {"floor", "min_write_interval_min", "holiday_after_h",
                                                    "holiday_setpoint", "observe"}


def test_nothing_written_while_the_setpoint_is_unknown():
    """After a restart the thermostat is not read yet: no blind write."""
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    p = d.plan(E, s, reading(hm(14), setpoint=None, demand=None), m)
    assert not any(c.service == "set_value" for c in p.commands)
    assert m.last_write_ts is None
    p = d.plan(E, s, reading(hm(14), setpoint=21.0, demand=18.0), m)
    assert any(c.service == "set_value" and c.data["value"] == 18.0 for c in p.commands)


def house_reading(now_min, *, room, house, setpoint, ts=T0, link_ok=True, schedule_on=False):
    r = reading(now_min, room=room, setpoint=setpoint, ts=ts, schedule_on=schedule_on)
    return ThermostatReading(**{**r.__dict__, "house": house, "link_ok": link_ok})


def test_rooms_warmer_than_the_entrance_lower_the_setpoint():
    # Saturday 9:30: entrance thermostat 22.0, rooms 23.0 for 21 wanted.
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    p = d.plan(E, s, house_reading(hm(9, 30), room=22.0, house=23.0, setpoint=21.0), m)
    assert (p.wanted, p.target, p.correction) == (21.0, 20.0, -1.0)
    assert p.commands[-1].data == {"entity_id": "number.sp", "value": 20.0}


def test_cold_rooms_raise_the_setpoint_within_bounds():
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    p = d.plan(E, s, house_reading(hm(9), room=21.0, house=18.0, setpoint=21.0), m)
    assert p.target == 22.5  # +1.5 at most


def test_warm_entrance_does_not_raise_once_the_house_has_its_target():
    # 5/12 21:34: entrance 21.6, house 21.1 for 21 wanted. Raising to 21.5
    # relaunched the boiler for an hour and the bedrooms reached 22.2.
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    p = d.plan(E, s, house_reading(hm(21, 34), room=21.62, house=21.12, setpoint=21.0), m)
    assert (p.target, p.correction, p.commands) == (21.0, 0.0, [])


def test_warm_entrance_raises_while_the_house_is_below_target():
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    p = d.plan(E, s, house_reading(hm(21), room=21.0, house=20.4, setpoint=21.0), m)
    assert (p.target, p.correction) == (21.5, 0.5)
    # Once the house reaches its target the raise goes away.
    p = d.plan(E, s, house_reading(hm(21, 30), room=21.6, house=21.0, setpoint=21.5, ts=T0 + 1800), m)
    assert p.target == 21.0
    assert p.commands[-1].data["value"] == 21.0


def test_small_gap_inside_the_dead_band_writes_nothing():
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    p = d.plan(E, s, house_reading(hm(9), room=20.2, house=20.5, setpoint=21.0), m)
    assert p.commands == []


def test_no_house_temperature_keeps_the_plain_target():
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    p = d.plan(E, s, house_reading(hm(9), room=20.0, house=None, setpoint=20.0), m)
    assert p.target == 21.0
    assert p.commands[-1].data["value"] == 21.0


def test_manual_setpoint_is_not_corrected():
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    d.plan(E, s, house_reading(hm(9), room=21.0, house=21.0, setpoint=21.0, ts=T0), m)
    p = d.plan(E, s, house_reading(hm(9, 30), room=21.0, house=23.0, setpoint=23.0, ts=T0 + 1800), m)
    assert (p.reason, p.target, p.commands) == (MANUAL, 23.0, [])


def test_write_lost_on_the_bus_is_rewritten_not_taken_for_a_hand():
    # 23:00 Night: 19 written over 21, HA echoes 19, the bus dropped it and
    # the 23:06 read brings 21 back: rewrite 19, no 3 h « manual » hold.
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    p = d.plan(E, s, house_reading(hm(23), room=21.0, house=21.0, setpoint=21.0, ts=T0), m)
    assert p.commands[-1].data["value"] == 19.0
    d.plan(E, s, house_reading(hm(23, 1), room=21.0, house=21.0, setpoint=19.0, ts=T0 + 60), m)
    p = d.plan(E, s, house_reading(hm(23, 7), room=21.0, house=21.0, setpoint=21.0, ts=T0 + 420), m)
    assert p.reason == NIGHT
    assert p.commands[-1].data == {"entity_id": "number.sp", "value": 19.0}


def test_second_return_to_the_old_value_is_a_hand():
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    d.plan(E, s, house_reading(hm(23), room=21.0, house=21.0, setpoint=21.0, ts=T0), m)
    d.plan(E, s, house_reading(hm(23, 1), room=21.0, house=21.0, setpoint=19.0, ts=T0 + 60), m)
    d.plan(E, s, house_reading(hm(23, 7), room=21.0, house=21.0, setpoint=21.0, ts=T0 + 420), m)
    d.plan(E, s, house_reading(hm(23, 8), room=21.0, house=21.0, setpoint=19.0, ts=T0 + 480), m)
    p = d.plan(E, s, house_reading(hm(23, 20), room=21.0, house=21.0, setpoint=21.0, ts=T0 + 1200), m)
    assert (p.reason, p.wanted, p.commands) == (MANUAL, 21.0, [])


def test_link_down_writes_nothing_and_takes_no_hand():
    # 03:01 the bus adapter drops; 07:00 Day asks 21 but nothing can reach the
    # thermostat; HA showing our own echo or a stale value is never a hand.
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    d.plan(E, s, house_reading(hm(23), room=21.0, house=21.0, setpoint=19.0, ts=T0), m)
    p = d.plan(E, s, house_reading(hm(3, 1), room=20.0, house=20.0, setpoint=19.0, ts=T0 + 4 * 3600, link_ok=False), m)
    assert p.link_lost and p.commands == []
    p = d.plan(E, s, house_reading(hm(7), room=19.0, house=19.0, setpoint=19.0, ts=T0 + 8 * 3600, link_ok=False), m)
    assert (p.reason, p.wanted, p.link_lost, p.commands) == (DAY, 21.0, True, [])
    assert m.link_lost_since_ts == T0 + 4 * 3600
    # unknown (ebusd restarting) keeps it down
    p = d.plan(E, s, house_reading(hm(7, 1), room=19.0, house=19.0, setpoint=21.0, ts=T0 + 8 * 3600 + 60, link_ok=None), m)
    assert p.link_lost and m.manual_value is None


def test_link_back_rewrites_even_when_ha_shows_the_right_value():
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    d.plan(E, s, house_reading(hm(23), room=21.0, house=21.0, setpoint=19.0, ts=T0), m)
    d.plan(E, s, house_reading(hm(3), room=20.0, house=20.0, setpoint=19.0, ts=T0 + 4 * 3600, link_ok=False), m)
    # HA shows 21 (optimistic echo of a write that never went out)
    p = d.plan(E, s, house_reading(hm(8), room=19.0, house=19.0, setpoint=21.0, schedule_on=False, ts=T0 + 9 * 3600), m)
    assert not p.link_lost and p.reason == DAY
    assert {"entity_id": "switch.prog"} in [c.data for c in p.commands if c.service == "turn_off"]
    assert p.commands[-1].data == {"entity_id": "number.sp", "value": 21.0}
    # next tick: nothing more
    p = d.plan(E, s, house_reading(hm(8, 1), room=19.0, house=19.0, setpoint=21.0, schedule_on=False, ts=T0 + 9 * 3600 + 60), m)
    assert p.commands == []


def test_link_back_real_read_of_the_old_value_is_rewritten_not_a_hand():
    d, s, m = ThermostatDriver(), live(), ThermostatMemory()
    d.plan(E, s, house_reading(hm(23), room=21.0, house=21.0, setpoint=19.0, ts=T0), m)
    d.plan(E, s, house_reading(hm(3), room=20.0, house=20.0, setpoint=19.0, ts=T0 + 4 * 3600, link_ok=False), m)
    d.plan(E, s, house_reading(hm(8), room=19.0, house=19.0, setpoint=21.0, ts=T0 + 9 * 3600), m)
    # the thermostat is read again: it really held 19 and the rewrite was lost
    p = d.plan(E, s, house_reading(hm(8, 5), room=19.0, house=19.0, setpoint=19.0, ts=T0 + 9 * 3600 + 300), m)
    assert p.reason == DAY
    assert p.commands[-1].data == {"entity_id": "number.sp", "value": 21.0}
