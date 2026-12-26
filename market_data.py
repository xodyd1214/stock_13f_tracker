"""Shared checks for Yahoo daily bars and bounded retries for market data."""
from datetime import datetime, time as clock
import math
import sys
import time

import requests

from market_calendar import DAY, EASTERN, close_time, last_close

SOURCE_ERRORS = (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError, OverflowError)
RETRY_DELAYS = (1, 2, 4)


def retry_source(label, read):
    """Try once, then up to three times. Retry validation failures as well as I/O."""
    for attempt, delay in enumerate((0, *RETRY_DELAYS)):
        if delay:
            time.sleep(delay)
        try:
            return read(attempt)
        except SOURCE_ERRORS as exc:
            if isinstance(exc, requests.HTTPError) and exc.response is not None:
                code = exc.response.status_code
                if 400 <= code < 500 and code not in (408, 429):
                    raise
            if attempt == len(RETRY_DELAYS):
                raise
            print(f'{label}: {str(exc) or type(exc).__name__}; retry {attempt + 1}/{len(RETRY_DELAYS)}', file=sys.stderr)


def daily_range(day, days):
    """Yahoo period2 is exclusive. Use local midnights across DST boundaries."""
    def midnight(d):
        return int(datetime.combine(d, clock.min, EASTERN).timestamp())
    return {'period1': midnight(day - days * DAY), 'period2': midnight(day + DAY)}


def valid_price(value):
    return type(value) in (int, float) and math.isfinite(value) and value > 0


def same_price(price, close):
    # Daily bars contain floating-point noise. Compare unadjusted USD prices in cents.
    return valid_price(price) and valid_price(close) and round(price, 2) == round(close, 2)


def confirm_close(day, raw_close, price, observed, now):
    """Require both a dated daily bar and a matching print near the session close."""
    end = close_time(day).timestamp()
    if day != last_close(now):
        raise ValueError(f'Expected close for {last_close(now)}, got {day}')
    if not valid_price(observed) or not (end - 60 <= observed < end + 3600 and observed <= now.timestamp()):
        raise ValueError(f'No closing trade for {day}: marketTime={observed}')
    if not same_price(price, raw_close):
        raise ValueError(f'Close mismatch for {day}: last={price}, daily={raw_close}')
