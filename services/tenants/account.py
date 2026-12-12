"""obs-account-api: self-service sign-up, and a tenant's own account in the app.

  POST /v1/signup                     public: {email, company} -> 202; the account is made in
                                      the background and its owner emailed a temporary password
  GET  /v1/app/account                the tenant: plan, daily cap and today's data, its users
                                      and API keys (never the keys themselves), and who you are
  POST   /v1/app/account/users        owners: invite {email, role?}
  DELETE /v1/app/account/users/{email}   owners: remove someone (not yourself)
  POST   /v1/app/account/keys         owners: a new API key {scope: ingest | read, name?}, shown once
  DELETE /v1/app/account/keys/{id}    owners: revoke a key
  GET  /v1/app/account/drop-rules     the tenant's drop rules (data discarded as it arrives)
  PUT  /v1/app/account/drop-rules     owners: replace them {rules: [...]} (see check_drop_rules)
  GET  /v1/app/account/gpu-prices     the tenant's own prices per GPU hour (the GPU pages' defaults otherwise)
  PUT  /v1/app/account/gpu-prices     owners: replace them {prices: [{pattern, label, usd_per_hour}]}
  GET  /v1/app/account/meters?days=N  per UTC day (today and the N-1 before, N <= 31): records
                                      received and, per signal, received (in_<s>) and dropped
  POST /v1/app/account/billing/checkout  owners: {url} of a Stripe Checkout page to add payment
                                      details and start the subscription (billing.py)
  POST /v1/app/account/billing/portal    owners: {url} of the Stripe customer portal
  POST /v1/stripe/webhook             public, signed by Stripe: subscription started, changed, ended

The tenant comes only from the signed-in user's token (custom:tenant). Changes are made by
obs-tenant-admin (invoked here), which owns keys, streams and logins; this function only checks
who may ask.

Sign-up abuse: the answer never says whether an email already has an account (that address gets
an email instead), an address is set up at most once an hour, and sign-ups are capped per source
address and per day (SIGNUPS_PER_DAY) across the platform. A hidden form field ("website")
that people leave empty catches simple bots.
"""

import hashlib
import json
import os
import re
import secrets
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from urllib.parse import unquote

import boto3
from botocore.exceptions import ClientError

import billing
import emails

TABLE = os.environ["TENANTS_TABLE"]
ADMIN_FUNCTION = os.environ.get("ADMIN_FUNCTION", "obs-tenant-admin")
SIGNUPS_PER_DAY = int(os.environ.get("SIGNUPS_PER_DAY", "100"))
SIGNUPS_PER_ADDRESS = int(os.environ.get("SIGNUPS_PER_ADDRESS", "5"))   # per source address a day
# The public Playground (live demo): visitors are signed in as one read-only "viewer" of the demo tenant.
DEMO_USER = os.environ.get("DEMO_USER", "")                     # empty: no demo
DEMO_PASSWORD_PARAM = os.environ.get("DEMO_PASSWORD_PARAM", "/obs/demo/viewer-password")
APP_CLIENT_ID = os.environ.get("APP_CLIENT_ID", "")
DEMO_SESSIONS_PER_ADDRESS = int(os.environ.get("DEMO_SESSIONS_PER_ADDRESS", "30"))   # per hour
DEMO_SESSIONS_PER_DAY = int(os.environ.get("DEMO_SESSIONS_PER_DAY", "3000"))
VIEWER_REFUSED = "you have read-only access to this account"
MAX_KEYS, MAX_USERS = 20, 50
REPORT_MAX_BYTES = 200_000          # one shared report's JSON
REPORT_DAYS = 30                    # a shared report's link works this long
REPORTS_PER_DAY = 200               # per account
RESERVED = {"admin", "api", "app", "www", "leasyd", "canary", "ingest", "status", "support", "test"}
_EMAIL = re.compile(r"^[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s]{2,}$")
_KEY_ID = re.compile(r"^[A-Za-z0-9]{1,32}$")

ddb = boto3.resource("dynamodb")
table = ddb.Table(TABLE)
lam = boto3.client("lambda")
ssm = boto3.client("ssm")
cognito = boto3.client("cognito-idp")


class Refused(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def handler(event, context):
    try:
        resource = event.get("resource") or ""
        method = event.get("httpMethod", "GET")
        if resource == "/v1/stripe/webhook":
            return _http(200, stripe_webhook(event))
        body = _body(event)
        if resource == "/v1/signup":
            if method != "POST":
                raise Refused(405, "method not allowed")
            return _http(202, signup(body, _source_address(event)))
        if resource == "/v1/reports/{id}":
            if method != "GET":
                raise Refused(405, "method not allowed")
            return _http(200, shared_report((event.get("pathParameters") or {}).get("id")))
        if resource == "/v1/demo/session":
            if method != "POST":
                raise Refused(405, "method not allowed")
            return _http(200, demo_session(_source_address(event)))
        claims = ((event.get("requestContext") or {}).get("authorizer") or {}).get("claims") or {}
        tenant, email = claims.get("custom:tenant"), (claims.get("email") or "").lower()
        if not tenant or not email:
            raise Refused(401, "sign in first")
        parts = [unquote(p) for p in ((event.get("pathParameters") or {}).get("proxy") or "").split("/") if p]
        params = event.get("queryStringParameters") or {}
        return _http(*account(tenant, email, method, parts, body, params))
    except (Refused, billing.BillingError) as e:
        return _http(e.status, {"error": str(e)})


# ------------------------------------------------------------------ sign-up

VERIFY_HOURS = 24   # a sign-up's confirmation link works this long


def _digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


def signup(body, address):
    """POST /v1/signup {email, company}: with SES on, emails a link to confirm the address; the account
    is made only once it's followed ({verify: token}, from the app's #/signup?verify=...). Without SES,
    the account is made at once and Cognito emails the temporary password (which proves the address)."""
    if body.get("verify") is not None:
        return verify_signup(str(body.get("verify")), address)
    if body.get("website"):                     # the hidden field: a bot filled it in
        return _signup_answer()
    email = _email(body.get("email"))
    company = " ".join(str(body.get("company") or "").split())
    if not 2 <= len(company) <= 80:
        raise Refused(400, "company: 2-80 characters")
    day = _now().strftime("%Y-%m-%d")
    _count(f"rate#signup#{day}", SIGNUPS_PER_DAY)
    _count(f"rate#signup#{address}#{day}", SIGNUPS_PER_ADDRESS)
    # At most once an hour per address, whatever happens next (no repeated emails to anyone).
    try:
        table.put_item(Item={"pk": f"signup#{email}", "at": _iso(_now()), "company": company},
                       ConditionExpression="attribute_not_exists(pk) OR #at < :hour_ago",
                       ExpressionAttributeNames={"#at": "at"},
                       ExpressionAttributeValues={":hour_ago": _iso(_now() - timedelta(hours=1))})
    except ClientError as e:
        if e.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return _signup_answer()
        raise
    user = table.get_item(Key={"pk": f"user#{email}"}, ConsistentRead=True).get("Item")
    if user and user.get("status") == "active":
        if emails.enabled():
            emails.already_registered(email)
        return _signup_answer()
    if emails.enabled():
        # Only the token's hash is kept: a leaked table doesn't hand out confirmation links.
        token = secrets.token_urlsafe(32)
        table.put_item(Item={"pk": f"verify#{_digest(token)}", "email": email, "company": company,
                             "expires_at": _iso(_now() + timedelta(hours=VERIFY_HOURS))})
        try:
            emails.confirm_signup(email, company, f"{emails.APP_URL}/#/signup?verify={token}")
        except ClientError as e:   # SES refused (e.g. still in its sandbox): say so, keep nothing
            table.delete_item(Key={"pk": f"verify#{_digest(token)}"})
            table.delete_item(Key={"pk": f"signup#{email}"})
            print(json.dumps({"signup_confirmation_failed": e.response["Error"].get("Code", "")}))
            raise Refused(503, "We couldn't send the confirmation email just now. Please try again later, "
                               "or email support@leasyd.com.")
        print(json.dumps({"signup_confirmation_sent": True, "address": address}))
        return _signup_answer()
    _start_signup(email, company, address)
    return _signup_answer()


def verify_signup(token, address):
    """The confirmation link followed: the account is made (once; the link then stops working)."""
    if not re.fullmatch(r"[A-Za-z0-9_-]{20,100}", token):
        raise Refused(400, "This confirmation link isn't valid. Please sign up again.")
    try:
        item = table.delete_item(Key={"pk": f"verify#{_digest(token)}"}, ConditionExpression="attribute_exists(pk)",
                                 ReturnValues="ALL_OLD")["Attributes"]
    except ClientError as e:
        if e.response["Error"]["Code"] == "ConditionalCheckFailedException":
            raise Refused(400, "This confirmation link was already used or isn't valid. If you confirmed already, "
                               "your sign-in details are in your inbox; otherwise sign up again.")
        raise
    if item["expires_at"] < _iso(_now()):
        raise Refused(400, f"This confirmation link has expired (it works {VERIFY_HOURS} hours). Please sign up again.")
    email, company = item["email"], item["company"]
    user = table.get_item(Key={"pk": f"user#{email}"}, ConsistentRead=True).get("Item")
    if user and user.get("status") == "active":
        return {"status": "exists", "message": "You already have an account: sign in."}
    _start_signup(email, company, address)
    return {"status": "confirmed",
            "message": "Email confirmed. We're setting up your account: within a couple of minutes you'll get an "
                       "email with a temporary password; sign in with it here."}


def _start_signup(email, company, address):
    tenant = _reserve_tenant(company)
    table.update_item(Key={"pk": f"signup#{email}"}, UpdateExpression="SET tenant = :t",
                      ExpressionAttributeValues={":t": tenant})
    lam.invoke(FunctionName=ADMIN_FUNCTION, InvocationType="Event",
               Payload=json.dumps({"action": "signup", "tenant": tenant, "email": email, "company": company}).encode())
    print(json.dumps({"signup": tenant, "address": address}))


def _signup_answer():
    if emails.enabled():
        return {"status": "accepted",
                "message": "Check your inbox: click the link in our email to confirm your address, and we'll create your account."}
    return {"status": "accepted",
            "message": "Check your inbox: we're setting up your account and will email you a temporary "
                       "password within a couple of minutes."}


def _reserve_tenant(company):
    """A tenant name from the company's ("Acme Inc." -> acme-inc), made unique, reserved as "creating"."""
    base = re.sub(r"[^a-z0-9]+", "-", company.lower()).strip("-")[:30].strip("-")
    if len(base) < 3 or base in RESERVED or base.startswith(("t6-", "seed-", "leasyd")):
        base = (base + "-team" if len(base) >= 1 else "team")[:30]
    for attempt in range(5):
        name = base if attempt == 0 else f"{base}-{secrets.token_hex(2)}"
        try:
            table.put_item(Item={"pk": f"tenant#{name}", "tenant": name, "status": "creating", "plan": "free",
                                 "company": company, "created_at": _iso(_now())},
                           ConditionExpression="attribute_not_exists(pk)")
            return name
        except ClientError as e:
            if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
                raise
    raise Refused(503, "couldn't choose an account name; try again")


def _count(pk, limit, refused="too many sign-ups right now; please try again later"):
    try:
        table.update_item(Key={"pk": pk}, UpdateExpression="ADD n :one",
                          ConditionExpression="attribute_not_exists(n) OR n < :max",
                          ExpressionAttributeValues={":one": 1, ":max": limit})
    except ClientError as e:
        if e.response["Error"]["Code"] == "ConditionalCheckFailedException":
            raise Refused(429, refused)
        raise


# ------------------------------------------------------------------ the live demo

def demo_session(address):
    """POST /v1/demo/session (public): sign the visitor in to the Playground as the demo tenant's
    read-only viewer. Only the ID token (15 minutes; what the API's authorizer reads) is returned:
    no refresh or access token, so a visitor can't change the shared login. The app asks again
    when the token runs out. Every backend refuses a viewer's changes."""
    if not DEMO_USER or not APP_CLIENT_ID:
        raise Refused(404, "no live demo here")
    now = _now()
    _count(f"rate#demo#{now:%Y-%m-%d}", DEMO_SESSIONS_PER_DAY, "the Playground is busy; please try again later")
    _count(f"rate#demo#{address}#{now:%Y-%m-%dT%H}", DEMO_SESSIONS_PER_ADDRESS,
           "too many Playground sessions from your address; please try again later")
    password = ssm.get_parameter(Name=DEMO_PASSWORD_PARAM, WithDecryption=True)["Parameter"]["Value"]
    auth = cognito.initiate_auth(ClientId=APP_CLIENT_ID, AuthFlow="USER_PASSWORD_AUTH",
                                 AuthParameters={"USERNAME": DEMO_USER, "PASSWORD": password})["AuthenticationResult"]
    print(json.dumps({"demo_session": address}))
    return {"id_token": auth["IdToken"], "expires_in": auth.get("ExpiresIn", 900)}


def _source_address(event):
    """The caller's address. Through the app (CloudFront), API Gateway's X-Forwarded-For ends
    "<viewer>, <CloudFront edge>"; called directly, the last entry is the caller."""
    headers = {k.lower(): v for k, v in (event.get("headers") or {}).items()}
    chain = [a.strip() for a in (headers.get("x-forwarded-for") or "").split(",") if a.strip()]
    if "cloudfront" in (headers.get("via") or "").lower() and len(chain) >= 2:
        return chain[-2]
    return chain[-1] if chain else ((event.get("requestContext") or {}).get("identity") or {}).get("sourceIp", "unknown")


# ------------------------------------------------------------------ the tenant's account

def account(tenant, email, method, parts, body, params=None):
    me = table.get_item(Key={"pk": f"user#{email}"}).get("Item")
    if not me or me.get("tenant") != tenant or me.get("status") != "active":
        raise Refused(403, "you are not a user of this account")
    role = me.get("role", "owner")
    if not parts:
        if method != "GET":
            raise Refused(405, "method not allowed")
        if role == "viewer":       # read only: no one's email, no keys
            st = _admin("status", tenant)
            return 200, {"tenant": tenant, "company": st.get("company") or tenant, "plan": st.get("plan"),
                         "daily_cap_bytes": st.get("daily_cap_bytes"), "today": st.get("today"),
                         "searches": st.get("searches"), "trial_ends_at": None, "created_at": st.get("created_at"),
                         "you": {"email": email, "role": role}, "users": [], "keys": [],
                         "billing": {"enabled": False, "status": None, "has_customer": False, "started_at": None},
                         "limits": {"keys": MAX_KEYS, "users": MAX_USERS}}
        st, us = _admin("status", tenant), _admin("users", tenant)
        keys = [{"key_id": k["api_key_id"], "scope": k.get("scope", "ingest"), "status": k["status"],
                 "created_at": k.get("created_at"), "expires_at": k.get("expires_at"),
                 **({"name": k["name"]} if k.get("name") else {}),
                 **({"origins": k.get("origins")} if k.get("scope") == "browser" else {})}
                for k in st["keys"] if k["status"] in ("active", "expiring")]
        return 200, {"tenant": tenant, "company": st.get("company") or tenant, "plan": st.get("plan"),
                     "daily_cap_bytes": st.get("daily_cap_bytes"), "today": st.get("today"), "searches": st.get("searches"), "trial_ends_at": st.get("trial_ends_at"),
                     "created_at": st.get("created_at"), "you": {"email": email, "role": role},
                     "users": [u for u in us["users"] if u["status"] == "active"], "keys": keys,
                     "billing": {"enabled": bool(billing.settings()), "status": st.get("billing_status"),
                                 "has_customer": bool(st.get("stripe_customer_id")),
                                 "started_at": st.get("billing_started_at")},
                     "limits": {"keys": MAX_KEYS, "users": MAX_USERS}}
    if parts == ["drop-rules"] and method == "GET":
        item = table.get_item(Key={"pk": f"drop#{tenant}"}).get("Item") or {}
        return 200, {"rules": json.loads(item.get("rules_json", "[]")), "updated_at": item.get("updated_at"),
                     "updated_by": item.get("updated_by"), "limits": {"rules": MAX_DROP_RULES, "conditions": MAX_CONDITIONS}}
    if parts == ["meters"] and method == "GET":
        return 200, {"days": meters(tenant, (params or {}).get("days"))}
    if parts == ["gpu-prices"] and method == "GET":
        item = table.get_item(Key={"pk": f"gpuprices#{tenant}"}).get("Item") or {}
        return 200, {"prices": json.loads(item.get("prices_json", "[]")), "updated_at": item.get("updated_at"),
                     "updated_by": item.get("updated_by"), "limits": {"prices": MAX_GPU_PRICES}}
    if role == "viewer":
        raise Refused(403, VIEWER_REFUSED)
    if parts == ["reports"] and method == "POST":       # members too: anyone who can see the data may share it
        return 201, share_report(tenant, email, body.get("report"))
    if role != "owner":
        raise Refused(403, "only the account's owners can change its users, keys, drop rules and GPU prices")
    if parts == ["drop-rules"] and method == "PUT":
        rules = check_drop_rules(body.get("rules"))
        table.put_item(Item={"pk": f"drop#{tenant}", "tenant": tenant, "rules_json": json.dumps(rules),
                             "updated_at": _iso(_now()), "updated_by": email})
        print(json.dumps({"drop_rules_saved": len(rules), "tenant": tenant, "by": email}))
        return 200, {"rules": rules}
    if parts == ["gpu-prices"] and method == "PUT":
        prices = check_gpu_prices(body.get("prices"))
        table.put_item(Item={"pk": f"gpuprices#{tenant}", "tenant": tenant, "prices_json": json.dumps(prices),
                             "updated_at": _iso(_now()), "updated_by": email})
        print(json.dumps({"gpu_prices_saved": len(prices), "tenant": tenant, "by": email}))
        return 200, {"prices": prices}
    if parts[:1] == ["billing"] and method == "POST" and len(parts) == 2 and parts[1] in ("checkout", "portal"):
        rec = table.get_item(Key={"pk": f"tenant#{tenant}"}, ConsistentRead=True).get("Item") or {}
        out = billing.checkout(tenant, email, rec) if parts[1] == "checkout" else billing.portal(rec)
        print(json.dumps({"billing": parts[1], "tenant": tenant, "by": email}))
        return 200, out
    what, ident = parts[0], (parts[1] if len(parts) > 1 else None)
    if what == "users" and method == "POST" and ident is None:
        users = [u for u in _admin("users", tenant)["users"] if u["status"] == "active"]
        if len(users) >= MAX_USERS:
            raise Refused(400, f"at most {MAX_USERS} users")
        r = body.get("role", "member")
        out = _admin("invite-user", tenant, email=_email(body.get("email")), role=r, invited_by=email)
        return 201, out
    if what == "users" and method == "DELETE" and ident:
        if ident.lower() == email:
            raise Refused(400, "you can't remove yourself")
        return 200, _admin("remove-user", tenant, email=_email(ident))
    if what == "keys" and method == "POST" and ident is None:
        live = [k for k in _admin("status", tenant)["keys"] if k["status"] in ("active", "expiring")]
        if len(live) >= MAX_KEYS:
            raise Refused(400, f"at most {MAX_KEYS} keys; revoke one first")
        scope = body.get("scope", "ingest")
        extra = {"origins": body.get("origins")} if scope == "browser" else {}
        if body.get("name") not in (None, ""):
            extra["name"] = body.get("name")
        out = _admin("add-key", tenant, scope=scope, **extra)
        print(json.dumps({"key_created": out["key_id"], "tenant": tenant, "by": email, "scope": scope}))
        return 201, {"key_id": out["key_id"], "scope": out["scope"], "api_key": out["api_key"],
                     **({"name": out["name"]} if out.get("name") else {}),
                     **({"origins": out["origins"]} if "origins" in out else {})}
    if what == "keys" and method == "DELETE" and ident and _KEY_ID.match(ident):
        out = _admin("revoke", tenant, key_id=ident)
        print(json.dumps({"key_revoked": ident, "tenant": tenant, "by": email}))
        return 200, out
    raise Refused(404, "not found")


# ------------------------------------------------------------------ shared reports

_REPORT_ID = re.compile(r"^[A-Za-z0-9_-]{20,40}$")


def share_report(tenant, email, report):
    """A snapshot of a report (built in the app from the account's own data) behind an unguessable
    link that works REPORT_DAYS: whoever has the link sees that snapshot and nothing else (no live
    query, no other data). Kept as report#<id>; DynamoDB's TTL removes it after."""
    if not isinstance(report, dict):
        raise Refused(400, "report: an object")
    raw = json.dumps(report, separators=(",", ":"))
    if len(raw) > REPORT_MAX_BYTES:
        raise Refused(400, f"report: at most {REPORT_MAX_BYTES // 1000} KB")
    now = _now()
    _count(f"rate#report#{tenant}#{now:%Y-%m-%d}", REPORTS_PER_DAY, "too many shared reports today; please try again tomorrow")
    rid, until = secrets.token_urlsafe(18), now + timedelta(days=REPORT_DAYS)
    table.put_item(Item={"pk": f"report#{rid}", "tenant": tenant, "created_by": email, "created_at": _iso(now),
                         "expires_at": _iso(until), "expires": int(until.timestamp()), "report_json": raw})
    print(json.dumps({"report_shared": rid, "tenant": tenant, "by": email, "bytes": len(raw)}))
    return {"id": rid, "expires_at": _iso(until)}


def shared_report(rid):
    """GET /v1/reports/{id} (public): the snapshot, while its link works."""
    if not rid or not _REPORT_ID.match(rid):
        raise Refused(404, "this report link doesn't exist or has expired")
    item = table.get_item(Key={"pk": f"report#{rid}"}).get("Item")
    if not item or item["expires_at"] <= _iso(_now()):
        raise Refused(404, "this report link doesn't exist or has expired")
    return {"report": json.loads(item["report_json"]), "created_at": item["created_at"], "expires_at": item["expires_at"]}


# ------------------------------------------------------------------ Stripe's events

def stripe_webhook(event):
    """POST /v1/stripe/webhook: verified with the endpoint's signing secret, then handed to
    obs-tenant-admin (set-billing). Unknown tenants are ignored (answered 200, so Stripe stops)."""
    if event.get("httpMethod") != "POST":
        raise Refused(405, "method not allowed")
    raw = event.get("body") or ""
    if event.get("isBase64Encoded"):
        import base64
        raw = base64.b64decode(raw)
    else:
        raw = raw.encode()
    headers = {k.lower(): v for k, v in (event.get("headers") or {}).items()}

    def subscribed(tenant, customer, subscription, email):
        _billing(tenant, billing_status="active", customer=customer, subscription=subscription, new=True)

    def changed(tenant, **fields):
        _billing(tenant, **fields)

    return billing.webhook(raw, headers.get("stripe-signature"), subscribed, changed)


def _billing(tenant, **fields):
    try:
        out = _admin("set-billing", tenant, **fields)
    except Refused as e:     # e.g. a tenant deleted since: nothing to change
        out = {"error": str(e)}
    print(json.dumps({"set_billing": tenant, **fields, "result": out}, default=str))


# ------------------------------------------------------------------ GPU prices

MAX_GPU_PRICES = 30
_GPU_PATTERN = re.compile(r"^[A-Za-z0-9 ._\-()|\\*+?]{1,64}$")


def check_gpu_prices(prices):
    """Validated GPU prices: [{pattern, label, usd_per_hour}]. pattern is matched (case-insensitive,
    as a regular expression) against dcgm-exporter's modelName, e.g. "A100.*80" or "T4\\b"; the
    first matching entry wins (services/web/src/infra/model.ts, priceFor)."""
    if not isinstance(prices, list) or len(prices) > MAX_GPU_PRICES:
        raise Refused(400, f"prices: a list of at most {MAX_GPU_PRICES}")
    out = []
    for i, p in enumerate(prices):
        if not isinstance(p, dict):
            raise Refused(400, f"prices[{i}]: an object")
        pattern, label, usd = str(p.get("pattern") or "").strip(), str(p.get("label") or "").strip()[:64], p.get("usd_per_hour")
        if not _GPU_PATTERN.match(pattern):
            raise Refused(400, f"prices[{i}].pattern: 1-64 letters, digits, spaces and . _ - ( ) | \\ * + ?")
        try:
            re.compile(pattern)
        except re.error:
            raise Refused(400, f"prices[{i}].pattern: not a valid pattern")
        if isinstance(usd, bool) or not isinstance(usd, (int, float)) or not 0 < usd <= 1000:
            raise Refused(400, f"prices[{i}].usd_per_hour: a number above 0, at most 1000")
        out.append({"pattern": pattern, "label": label or pattern, "usd_per_hour": round(float(usd), 4)})
    return out


# ------------------------------------------------------------------ drop rules and meters

MAX_DROP_RULES, MAX_CONDITIONS, MAX_IN_VALUES = 50, 5, 50
DROP_SIGNALS = ("logs", "traces", "metrics")
DROP_OPS = {"=", "!=", "<", "<=", ">", ">=", "in", "contains"}
NUMERIC_OPS = {"<", "<=", ">", ">="}
DROP_FIELDS = {"logs": {"service", "severity_number", "severity_text", "body"},
               "traces": {"service", "name", "kind", "status_code", "duration_ns"},
               "metrics": {"service", "metric_name"}}
_ATTR_FIELD = re.compile(r"^(attributes|resource)\.[A-Za-z0-9_.\-/:]{1,128}$")
_RULE_ID = re.compile(r"^[a-z0-9]{1,16}$")


def check_drop_rules(rules):
    """Validated drop rules (see services/ingest/droprules.py for how ingest applies them)."""
    if not isinstance(rules, list) or len(rules) > MAX_DROP_RULES:
        raise Refused(400, f"rules: a list of at most {MAX_DROP_RULES}")
    out = []
    for i, r in enumerate(rules):
        where = f"rule {i + 1}"
        if not isinstance(r, dict):
            raise Refused(400, f"{where}: not an object")
        name = str(r.get("name") or "").strip()[:80] or f"Rule {i + 1}"
        signal = r.get("signal")
        if signal not in DROP_SIGNALS:
            raise Refused(400, f"{where}: signal must be one of {', '.join(DROP_SIGNALS)}")
        try:
            keep = float(r.get("keep_percent", 0))
        except (TypeError, ValueError):
            raise Refused(400, f"{where}: keep_percent must be a number")
        if not 0 <= keep < 100:
            raise Refused(400, f"{where}: keep_percent must be 0 (drop all) to 99.9")
        conds = r.get("conditions")
        if not isinstance(conds, list) or not 1 <= len(conds) <= MAX_CONDITIONS:
            raise Refused(400, f"{where}: 1 to {MAX_CONDITIONS} conditions")
        checked = []
        for c in conds:
            if not isinstance(c, dict):
                raise Refused(400, f"{where}: a condition is not an object")
            field, op, value = c.get("field"), c.get("op"), c.get("value")
            if not isinstance(field, str) or not (field in DROP_FIELDS[signal] or _ATTR_FIELD.match(field)):
                raise Refused(400, f"{where}: unknown field {field!r} for {signal}")
            if op not in DROP_OPS:
                raise Refused(400, f"{where}: op must be one of {', '.join(sorted(DROP_OPS))}")
            if op in NUMERIC_OPS:
                if isinstance(value, bool) or not isinstance(value, (int, float)):
                    raise Refused(400, f"{where}: {field} {op} needs a number")
            elif op == "in":
                if not isinstance(value, list) or not 1 <= len(value) <= MAX_IN_VALUES:
                    raise Refused(400, f"{where}: 'in' takes a list of 1 to {MAX_IN_VALUES} values")
                value = [str(v)[:256] for v in value]
            else:
                if not isinstance(value, (str, int, float)) or isinstance(value, bool) or str(value) == "":
                    raise Refused(400, f"{where}: {field} {op} needs a value")
                value = value if isinstance(value, (int, float)) else value[:256]
            checked.append({"field": field, "op": op, "value": value})
        rid = r.get("id") if isinstance(r.get("id"), str) and _RULE_ID.match(r["id"]) else secrets.token_hex(4)
        out.append({"id": rid, "name": name, "signal": signal, "enabled": r.get("enabled", True) is not False,
                    "keep_percent": int(keep) if keep == int(keep) else keep, "conditions": checked})
    return out


def meters(tenant, days=None):
    """Today and the days before (UTC), newest first: records received and, per signal, received and dropped."""
    try:
        n = max(1, min(31, int(days or 2)))
    except (TypeError, ValueError):
        raise Refused(400, "days must be a number")
    out, today = [], _now()
    for i in range(n):
        day = (today - timedelta(days=i)).strftime("%Y-%m-%d")
        m = table.get_item(Key={"pk": f"meter#{tenant}#{day}"}).get("Item") or {}
        out.append({"day": day, **{k: int(v) for k, v in m.items()
                                   if k not in ("pk", "tenant", "day") and isinstance(v, (int, float, Decimal))}})
    return out


def _admin(action, tenant, **kw):
    r = lam.invoke(FunctionName=ADMIN_FUNCTION, Payload=json.dumps({"action": action, "tenant": tenant, **kw}).encode())
    out = json.loads(r["Payload"].read() or b"{}")
    if r.get("FunctionError"):
        raise RuntimeError(f"obs-tenant-admin {action} failed: {out}")
    if "error" in out:
        raise Refused(400, out["error"])
    return out


# ------------------------------------------------------------------ helpers

def _email(v):
    e = str(v or "").strip().lower()
    if not _EMAIL.match(e):
        raise Refused(400, "email: an email address")
    return e


def _body(event):
    raw = event.get("body") or ""
    if event.get("isBase64Encoded"):
        import base64
        raw = base64.b64decode(raw).decode()
    try:
        b = json.loads(raw) if raw else {}
    except ValueError:
        raise Refused(400, "body: a JSON object")
    if not isinstance(b, dict):
        raise Refused(400, "body: a JSON object")
    return b


def _now():
    return datetime.now(timezone.utc)


def _iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _http(status, body):
    return {"statusCode": status, "headers": {"Content-Type": "application/json"}, "body": json.dumps(body, default=str)}
