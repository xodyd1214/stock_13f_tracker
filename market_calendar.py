"""US equity sessions, in New York time. See https://www.nyse.com/markets/hours-calendars."""
from datetime import date, datetime, time, timedelta
from functools import lru_cache
from zoneinfo import ZoneInfo

EASTERN = ZoneInfo('America/New_York')
DAY = timedelta(days=1)


def _observed(day):
    if day.weekday() == 5 and day.month != 1:  # No Friday holiday for a Saturday New Year.
        return day - DAY
    return day + DAY if day.weekday() == 6 else day


def _weekday(year, month, weekday, nth):
    first = date(year, month, 1)
    return first + timedelta(days=(weekday - first.weekday()) % 7 + (nth - 1) * 7)


def _good_friday(year):
    # Gregorian Easter (Meeus/Jones/Butcher), minus two days.
    a = year % 19
    b, c = divmod(year, 100)
    d, e = divmod(b, 4)
    g = (b - (b + 8) // 25 + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i, k = divmod(c, 4)
    offset = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * offset) // 451
    month, day = divmod(h + offset - 7 * m + 114, 31)
    return date(year, month, day + 1) - 2 * DAY


@lru_cache(maxsize=16)
def holidays(year):
    closures = {_observed(date(year, 1, 1)), _weekday(year, 1, 0, 3), _weekday(year, 2, 0, 3),
                _good_friday(year), _weekday(year, 6, 0, 1) - 7 * DAY,
                _observed(date(year, 7, 4)), _weekday(year, 9, 0, 1),
                _weekday(year, 11, 3, 4), _observed(date(year, 12, 25))}
    if year >= 2022:
        closures.add(_observed(date(year, 6, 19)))
    if year == 2025:
        closures.add(date(2025, 1, 9))
    return frozenset(closures)


def trading_day(day):
    return day.weekday() < 5 and day not in holidays(day.year)


def close_time(day):
    early = ((day.month, day.day) in ((7, 3), (12, 24)) or day == _weekday(day.year, 11, 3, 4) + DAY)
    return datetime.combine(day, time(13 if early else 16), EASTERN)


def last_close(now):
    day = now.astimezone(EASTERN).date()
    while not trading_day(day) or now < close_time(day):
        day -= DAY
    return day


def close_valid_until(observed):
    """Only a closing observation can bridge a market closure."""
    if type(observed) not in (int, float) or not 0 < observed < 253402214400:
        return None
    stamp = datetime.fromtimestamp(observed, EASTERN)
    day = stamp.date()
    if not trading_day(day) or not close_time(day) <= stamp < close_time(day) + timedelta(hours=1):
        return None
    day += DAY
    while not trading_day(day):
        day += DAY
    return int(close_time(day).timestamp())


def quote_clock(observed, now):
    until = close_valid_until(observed)
    if until is not None:
        return -300 <= now - observed and now < until
    # Intraday observations never acquire a weekend extension.
    if type(observed) not in (float, int) or not 0 < observed < 253402214400 or not -300 <= now - observed <= 86400:
        return False
    stamp = datetime.fromtimestamp(observed, EASTERN)
    return (now - observed <= 300 or
            (trading_day(stamp.date()) and stamp.time() >= time(9, 30)
             and stamp < close_time(stamp.date()) and now < close_time(stamp.date()).timestamp()))
