# python-dateutil: date parsing, relative deltas, recurrence rules and time zones; pandas needs
# it (and it needs six). Pure Python: its wheel is taken as the project publishes it
# (tools/toolchain/wheels/build.sh says how). 2.9.0.post0, not 3.0.0 or 4.0.0 (October and
# November 2026): those need the tzdata package on every platform, a copy of the IANA data the
# box has in /usr/share/zoneinfo; pandas asks for >= 2.9.0. Apache-2.0 AND BSD-3-Clause
# (LICENSE: changes since 2017-12-01 under both, the earlier code BSD-3-Clause).
version=2.9.0.post0
wheel="https://files.pythonhosted.org/packages/ec/57/56b9bcc3c9c6a792fcbaf139543cee77261f3651ca9da0c93f5c1221264b/python_dateutil-2.9.0.post0-py2.py3-none-any.whl a8b2bc7bffae282281c8140a97d3aa9c14da0b136dfe83f850eea9a5f7470427"

# Parsing, relativedelta, rrule, and time zones: tz.gettz() on the box's /usr/share/zoneinfo, and
# dateutil's own copy of the data (2024a, in its wheel: dateutil.zoneinfo). dateutil 2.9 reads only the
# 32-bit part of a TZif file, which zic's default ("slim") files leave empty: it took every zone there
# for UTC until tools/toolchain/build-tzdata.sh built them "fat". That part ends in 2037: from 2038
# dateutil gives standard time all year.
check() {
  python3 - <<'EOF'
from datetime import datetime
import dateutil
from dateutil import parser, rrule, tz, zoneinfo
from dateutil.relativedelta import relativedelta

assert dateutil.__version__ == "2.9.0.post0", dateutil.__version__
assert parser.parse("21 Nov 2026 12:34:56.5") == datetime(2026, 11, 21, 12, 34, 56, 500000)
assert parser.parse("03/04/2026", dayfirst=True) == datetime(2026, 4, 3)
assert parser.isoparse("2026-11-21T08:00:00+08:00").utcoffset().total_seconds() == 8 * 3600
assert datetime(2026, 1, 31) + relativedelta(months=+1) == datetime(2026, 2, 28)
fridays = list(rrule.rrule(rrule.WEEKLY, byweekday=rrule.FR, count=3, dtstart=datetime(2026, 11, 1)))
assert [d.day for d in fridays] == [6, 13, 20], fridays
hours = lambda zone, *day: datetime(*day, 12, tzinfo=zone).utcoffset().total_seconds() / 3600
# The day daylight saving time starts in 2026 (8 March): 23 hours long. The system's data, then dateutil's.
for ny in (tz.gettz("America/New_York"), zoneinfo.get_zonefile_instance().get("America/New_York")):
    assert [hours(ny, 2026, 3, d) for d in (7, 9)] == [-5, -4], (ny, [hours(ny, 2026, 3, d) for d in (7, 9)])
assert tz.gettz("America/New_York")._filename == "/usr/share/zoneinfo/America/New_York"
assert [hours(tz.gettz(z), 2026, 7, 1) for z in ("Europe/Berlin", "Asia/Shanghai", "Australia/Sydney", "UTC")] == [2, 8, 10, 0]
assert hours(tz.gettz("America/New_York"), 2037, 7, 1) == -4 and hours(tz.gettz("Europe/London"), 1990, 7, 1) == 1
assert datetime(2026, 11, 21, 12, tzinfo=tz.UTC).astimezone(tz.tzoffset("CST", 8 * 3600)).hour == 20
print("python-dateutil ok")
EOF
}
