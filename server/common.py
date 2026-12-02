import base64
import hashlib
import json
import math
import re
import time
import uuid
from datetime import UTC, date, datetime, timedelta, timezone
from decimal import Decimal
from functools import cache
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError, available_timezones


DAY = 86_400_000
MAX_SAFE_INTEGER = 2**53 - 1


class Problem(Exception):
    def __init__(self, status, code, title, **fields):
        super().__init__(title)
        self.status = status
        self.code = code
        self.fields = fields


def identifier():               # identifier() 用来生成一个新的 ID，方便项目区分不同的用户、设备、授权记录等
    return str(uuid.uuid4())    # uuid.uuid4() 生成一个随机 UUID； str(...) 把 UUID 转成字符串，方便保存到数据库或通过接口传输


def new_epoch():
    return f"epoch-{identifier()}"


def b64(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def unb64(value):
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def digest(value):
    return hashlib.sha256(value.encode("utf-8", errors="replace")).hexdigest()


def now_ms():
    return time.time_ns() // 1_000_000


def iso(ms=None):
    if ms is None:
        ms = now_ms()
    return datetime.fromtimestamp(ms / 1000, UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def timestamp(value):
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
        if parsed.tzinfo is None and re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
            parsed = parsed.replace(tzinfo=UTC)
        return round(parsed.timestamp() * 1000)
    except (ValueError, OverflowError, OSError):
        return None


def valid_stamp(value):
    return isinstance(value, str) and string_length(value) <= 100 and timestamp(value) is not None


def valid_date(value):
    if not isinstance(value, str):
        return False
    try:
        return date.fromisoformat(value).isoformat() == value
    except ValueError:
        return False


@cache
def case_insensitive_zones():
    return {name.lower(): name for name in available_timezones()}


def zone(value):
    if isinstance(value, str):
        try:
            return ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError):
            # The original server accepted case-insensitive IANA names and UTC offsets.
            alias = case_insensitive_zones().get(value.lower())
            if alias is not None:
                return ZoneInfo(alias)
            offset = re.fullmatch(r"([+-])([01][0-9]|2[0-3])(?::?([0-5][0-9]))?", value)
            if offset:
                minutes = int(offset[2]) * 60 + int(offset[3] or 0)
                return timezone(timedelta(minutes=minutes if offset[1] == "+" else -minutes))
    raise Problem(422, "VALIDATION_FAILED", "时区无效")


def local_date(value, stamp):
    return datetime.fromtimestamp(timestamp(stamp) / 1000, zone(value or "Asia/Shanghai")).date().isoformat()


def string_length(value):
    return len(value.encode("utf-16-le", errors="surrogatepass")) // 2


def short(value, limit, required=False):
    return isinstance(value, str) and string_length(value) <= limit and (not required or bool(value.strip()))


def number(value):
    return type(value) in (int, float) and math.isfinite(value)


def integer(value):
    return number(value) and value == int(value)


def js_string(value):
    if value is None:
        return "null"
    if value is True or value is False:
        return str(value).lower()
    if isinstance(value, dict):
        return "[object Object]"
    if isinstance(value, list):
        return ",".join(js_string(item) if item is not None else "" for item in value)
    return str(value)


def strict_equal(left, right):
    if type(left) is not type(right) and not (number(left) and number(right)):
        return False
    return left == right


def _property_order(key):
    if key.isascii() and key.isdigit() and len(key) <= 10:
        index = int(key)
        if index < 2**32 - 1 and str(index) == key:
            return index
    return 2**32


def wire_json(value):
    """Use the original JSON.stringify representation for persisted request fingerprints."""
    if isinstance(value, dict):
        pairs = (f"{wire_json(key)}:{wire_json(value[key])}" for key in sorted(value, key=_property_order))
        return "{" + ",".join(pairs) + "}"
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(map(wire_json, value)) + "]"
    if type(value) in (int, float):
        if not math.isfinite(value):
            return "null"
        if value == 0:
            return "0"
        if isinstance(value, int) and abs(value) <= MAX_SAFE_INTEGER:
            return str(value)
        text = repr(float(value))
        if 1e-6 <= abs(value) < 1e21:
            text = format(Decimal(text), "f")
            return text.rstrip("0").rstrip(".") if "." in text else text
        return re.sub(r"e([+-])0+(\d+)", r"e\1\2", text)
    encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return re.sub(r"[\ud800-\udfff]", lambda match: f"\\u{ord(match[0]):04x}", encoded)
