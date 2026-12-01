"""Builds the ports for the Lambda handlers from the environment (once per container)."""

import os

from adapters.aws import AwsChannels, AwsStore, SqsQueue, TenantDeploys, TenantMemory
from agent.claude_agent import ClaudeAgent
from agent.stub import StubAgent
from domain.workflow import HOURLY_CAP, SystemClock

TABLE = os.environ.get("TENANTS_TABLE", "obs-tenants")
BUCKET = os.environ.get("BUCKET", "")
QUEUE_URL = os.environ.get("QUEUE_URL", "")
AGENT = os.environ.get("AGENT", "stub")                      # stub | claude (the agent loop, whatever the model)
MODEL_API = os.environ.get("MODEL_API", "anthropic")          # anthropic (Claude, Messages API) | converse (any Bedrock model)
# Two depths, each a model and its prices (USD per million tokens). Each account picks one for its
# investigations (settings "depth"); "deep" when it hasn't.
DEPTHS = ("fast", "deep")
DEFAULT_DEPTH = "deep"
MODELS = {"fast": os.environ.get("MODEL_FAST") or os.environ.get("MODEL_ID") or os.environ.get("CLAUDE_MODEL", ""),
          "deep": os.environ.get("MODEL_DEEP") or os.environ.get("MODEL_ID") or os.environ.get("CLAUDE_MODEL", "")}
BEDROCK_REGION = os.environ.get("BEDROCK_REGION") or os.environ.get("AWS_REGION", "us-east-1")
ANTHROPIC_KEY_PARAM = os.environ.get("ANTHROPIC_KEY_PARAM", "/obs/anthropic/api_key")
PROMPT_PARAM = os.environ.get("PROMPT_PARAM", "")                # an SSM parameter replacing the built-in prompt
PRICES = {"fast": {"input": float(os.environ.get("PRICE_FAST_INPUT_PER_MTOK", "0.6")), "output": float(os.environ.get("PRICE_FAST_OUTPUT_PER_MTOK", "3"))},
          "deep": {"input": float(os.environ.get("PRICE_DEEP_INPUT_PER_MTOK", "4")), "output": float(os.environ.get("PRICE_DEEP_OUTPUT_PER_MTOK", "20"))}}
APP_URL = os.environ.get("APP_URL", "https://app.leasyd.com")
CAP = int(os.environ.get("HOURLY_CAP", str(HOURLY_CAP)))    # investigations a tenant may start an hour
API_URL = os.environ.get("API_URL", "https://ingest.leasyd.com")   # where webhooks are sent, feedback links point
KMS_KEY = os.environ.get("KMS_KEY", "alias/obs-checks")         # alert channels' URLs and secrets
EMAIL_FROM = os.environ.get("EMAIL_FROM", "")                   # SES sender; empty: no email to own users
FEEDBACK_TTL_S = int(os.environ.get("FEEDBACK_TTL_DAYS", "14")) * 86400

_built = {}


def store():
    if "store" not in _built:
        _built["store"] = AwsStore(TABLE, BUCKET)
    return _built["store"]


def queue():
    if "queue" not in _built:
        _built["queue"] = SqsQueue(QUEUE_URL)
    return _built["queue"]


def depth_of(tenant):
    """The account's choice for its investigations: fast or deep (settings), else DEFAULT_DEPTH."""
    d = (channels().settings(tenant) or {}).get("depth")
    return d if d in DEPTHS else DEFAULT_DEPTH


def agent(depth=DEFAULT_DEPTH):
    key = f"agent:{depth}"
    if key not in _built:
        if AGENT == "stub":
            _built[key] = StubAgent()
        elif AGENT == "claude":
            from adapters.claude import AnthropicLLM, ConverseLLM, SreTelemetry, SsmPrompts
            model = MODELS[depth]
            if not model:
                raise RuntimeError(f"AGENT=claude needs MODEL_{depth.upper()}")
            llm = (ConverseLLM(model, BEDROCK_REGION) if MODEL_API == "converse"
                   else AnthropicLLM(model, BEDROCK_REGION, ANTHROPIC_KEY_PARAM))
            _built[key] = ClaudeAgent(llm, SreTelemetry, SsmPrompts(PROMPT_PARAM), APP_URL, PRICES[depth],
                                      deploys_for=lambda tenant: TenantDeploys(store(), tenant),
                                      memory_for=lambda tenant: TenantMemory(store(), tenant))
        else:
            raise RuntimeError(f"AGENT={AGENT!r}: stub or claude")
    return _built[key]


def channels():
    if "channels" not in _built:
        _built["channels"] = AwsChannels(TABLE, KMS_KEY)
    return _built["channels"]


def senders():
    if "senders" not in _built:
        import boto3

        from adapters.channels import senders as make
        from adapters.http import post
        ses, sns = boto3.client("sesv2"), boto3.client("sns")

        def ses_send(to, subject, text, html):
            ses.send_email(FromEmailAddress=EMAIL_FROM, Destination={"ToAddresses": [to]},
                           Content={"Simple": {"Subject": {"Data": subject, "Charset": "UTF-8"},
                                               "Body": {"Text": {"Data": text, "Charset": "UTF-8"}, "Html": {"Data": html, "Charset": "UTF-8"}}}})

        def sns_publish(topic, subject, text):
            sns.publish(TopicArn=topic, Subject=subject, Message=text)
        _built["senders"] = make(post, ses_send if EMAIL_FROM else None, sns_publish)
    return _built["senders"]


def feedback_links(tenant, inv_id):
    """Right/Wrong links for one delivery: one new single-use token (either answer uses it up)."""
    token = store().issue_feedback(tenant, inv_id, clock().now(), FEEDBACK_TTL_S)
    url = f"{API_URL}/v1/investigations/feedback/{token}"
    return {"right": f"{url}?v=right", "wrong": f"{url}?v=wrong"}


def clock():
    return SystemClock()
