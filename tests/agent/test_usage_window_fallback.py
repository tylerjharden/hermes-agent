"""Tests for opt-in ``fallback.on_usage_window`` (#166022).

Covers:
- Default-off behavior preserved for Nous usage-window 402s and provider-hook quota opt-outs
- Opt-in fallback for Nous usage-window 402s (including plan reset timestamp forwarding)
- Opt-in fallback for provider-hook quota-exhausted allowance opt-outs (e.g. google-ai-ultra)
- Authoritative ``classified.error_context["reset_at"]`` precedence (including explicit ``None``)
- Same-credential skipping via ``FailureScope.CREDENTIAL`` on account-wide quota exhaustion
- Fail-fast terminal handling when opted in with no remaining fallback entries
- Strict fail-closed preservation for non-quota hook opt-outs (policy, entitlement, region, etc.)
- Auxiliary error policy integration
"""

from __future__ import annotations

import time
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from agent.auxiliary_error_policy import PAYMENT_ERROR, Failure, fallback_label
from agent.backend_identity import FailureScope
from agent.chat_completion_helpers import _should_skip_fallback_candidate
from agent.error_classifier import ClassifiedError, FailoverReason
from hermes_cli.config_schema import FallbackSection


class _FakeApiError(Exception):
    def __init__(self, status_code: int, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.message = message


class _FakeAgent:
    log_prefix = ""
    verbose = False
    provider = "google-ai-ultra"
    model = "gemini-4-carbon"
    base_url = "https://generativelanguage.googleapis.com/v1beta"
    _fallback_index = 0
    _credential_pool = None
    _credits_state = None
    _fallback_activated = False

    def __init__(self, *, fallback_chain=None, provider="google-ai-ultra", model="gemini-4-carbon"):
        self.provider = provider
        self.model = model
        self._entitlement_rejected_models = set()
        self._fallback_chain = list(fallback_chain) if fallback_chain is not None else [
            {"provider": "nous", "model": f"google/{model}"}
        ]
        self.calls: list[dict] = []

    def _has_pending_fallback(self):
        return self._fallback_index < len(self._fallback_chain)

    def _try_activate_fallback(self, **kwargs):
        self.calls.append(kwargs)
        if not self._has_pending_fallback():
            return False
        self._fallback_index += 1
        return True

    def __getattr__(self, name):
        return lambda *args, **kwargs: None


def _route(agent, classified, *, error_context=None, on_usage_window: bool):
    from agent.turn_recovery import TurnRetryState, route_classified_error

    err = _FakeApiError(classified.status_code or 429, classified.message)
    retry = TurnRetryState()
    cfg = {"fallback": {"on_usage_window": on_usage_window}}
    with patch("hermes_cli.config.load_config", return_value=cfg), patch(
        "agent.conversation_loop._arm_fallback_restart", lambda a, m, p, r: p
    ):
        verdict = route_classified_error(
            agent,
            err,
            classified,
            retry,
            error_msg=str(err),
            error_context=error_context or {},
            recovered_with_pool=False,
            base_url=agent.base_url,
            model=agent.model,
            messages=[],
            api_messages=[],
            system_message=None,
            active_system_prompt="",
            conversation_history=None,
            retry_count=1,
            max_retries=3,
            compression_attempts=0,
            max_compression_attempts=2,
            api_call_count=1,
            effective_task_id=None,
        )
    return verdict


def _settle(agent, classified, *, error_context=None, on_usage_window: bool):
    from agent.turn_api_error import settle_unrecovered_error
    from agent.turn_recovery import TurnRetryState

    err = _FakeApiError(classified.status_code or 429, classified.message)
    retry = TurnRetryState()
    cfg = {"fallback": {"on_usage_window": on_usage_window}}
    terminal = {"final_response": None, "terminal": True}
    with patch("hermes_cli.config.load_config", return_value=cfg), patch(
        "agent.conversation_loop._credential_refresh_profile", lambda a: None
    ), patch("agent.conversation_loop._arm_fallback_restart", lambda a, m, p, r: p), patch(
        "agent.turn_api_error.settle_delivered_partial", lambda *a, **k: False
    ), patch("agent.turn_api_error.nonretryable_client_error_result", lambda *a, **k: terminal), patch(
        "agent.fallback_cooldown._mark_entitlement_rejected_model", lambda *a, **k: None
    ):
        return settle_unrecovered_error(
            agent,
            api_error=err,
            classified=classified,
            _retry=retry,
            status_code=classified.status_code,
            error_msg=str(err),
            error_context=error_context or {},
            is_context_length_error=False,
            is_rate_limited=classified.reason in {FailoverReason.rate_limit, FailoverReason.billing},
            _is_zai_coding_overload=False,
            _provider=agent.provider,
            _base=agent.base_url,
            _model=agent.model,
            messages=[],
            api_messages=[],
            api_kwargs={},
            active_system_prompt="",
            conversation_history=None,
            approx_tokens=10,
            retry_count=1,
            max_retries=3,
            compression_attempts=0,
            api_call_count=1,
        )


def _ultra_allowance_verdict(*, reset_at=None) -> ClassifiedError:
    return ClassifiedError(
        reason=FailoverReason.rate_limit,
        status_code=429,
        provider="google-ai-ultra",
        model="gemini-4-carbon",
        message="You've reached your monthly Google AI Ultra allowance in third-party apps.",
        retryable=False,
        should_fallback=False,
        error_context={
            "google_error_kind": "allowance_limit",
            "quota_exhausted": True,
            "reset_at": reset_at,
            "hook_declines_fallback": True,
            "hook_declines_rotation": True,
        },
    )


def _nous_usage_window_verdict() -> ClassifiedError:
    return ClassifiedError(
        reason=FailoverReason.billing,
        status_code=402,
        provider="nous",
        model="google/gemini-4-neon",
        message="Usage window exhausted",
        retryable=False,
        should_fallback=False,
        error_context={"usage_window": True},
    )


def test_fallback_section_parses_on_usage_window():
    assert FallbackSection.parse({}).on_usage_window is False
    parsed = FallbackSection.parse({"on_usage_window": "yes"})
    assert parsed.on_usage_window is True
    assert parsed.problems == ()
    bad = FallbackSection.parse({"on_usage_window": "maybe"})
    assert bad.on_usage_window is False
    assert len(bad.problems) == 1
    assert bad.problems[0].path == "fallback.on_usage_window"


def test_nous_usage_window_default_off_does_not_fallback():
    agent = _FakeAgent(provider="nous", model="google/gemini-4-neon")
    verdict = _route(agent, _nous_usage_window_verdict(), on_usage_window=False)
    assert verdict.action == "fallthrough"
    assert agent.calls == []


def test_nous_usage_window_opt_in_falls_back_with_window_reset():
    agent = _FakeAgent(provider="nous", model="google/gemini-4-neon")
    resets_at_s = time.time() + 7200
    with patch("agent.turn_recovery._usage_window_reset_context", return_value={"reset_at": resets_at_s}):
        verdict = _route(agent, _nous_usage_window_verdict(), on_usage_window=True)
    assert verdict.action == "break"
    assert len(agent.calls) == 1
    assert agent.calls[0]["reason"] == FailoverReason.billing
    assert agent.calls[0]["reset_at"] == resets_at_s
    assert "failure_scope" not in agent.calls[0]


def test_google_ultra_allowance_default_off_blocks_fallback():
    agent = _FakeAgent()
    classified = _ultra_allowance_verdict(reset_at=None)
    assert _route(agent, classified, on_usage_window=False).action == "fallthrough"
    assert agent.calls == []
    settled = _settle(agent, classified, on_usage_window=False)
    assert settled.action == "return"
    assert agent.calls == []


def test_google_ultra_allowance_opt_in_falls_back_with_credential_scope_and_authoritative_reset():
    # Even when the raw HTTP header carried a bogus short Retry-After (30s) and a credential pool
    # exists, explicit reset_at=None and hook_declines_rotation=True must win.
    agent = _FakeAgent()
    agent._credential_pool = SimpleNamespace(has_available=lambda **_: True)
    classified = _ultra_allowance_verdict(reset_at=None)
    verdict = _route(
        agent,
        classified,
        error_context={"reset_at": time.time() + 30},
        on_usage_window=True,
    )
    assert verdict.action == "break"
    assert len(agent.calls) == 1
    assert agent.calls[0] == {
        "reason": FailoverReason.rate_limit,
        "reset_at": None,
        "failure_scope": FailureScope.CREDENTIAL,
    }


def test_google_ultra_allowance_opt_in_preserves_future_hook_reset_at():
    agent = _FakeAgent()
    future_reset = time.time() + 86400
    classified = _ultra_allowance_verdict(reset_at=future_reset)
    verdict = _route(agent, classified, error_context={}, on_usage_window=True)
    assert verdict.action == "break"
    assert agent.calls[0]["reset_at"] == future_reset


def test_google_ultra_allowance_opt_in_with_empty_chain_fails_fast_without_retries():
    agent = _FakeAgent(fallback_chain=[])
    classified = _ultra_allowance_verdict(reset_at=None)
    assert _route(agent, classified, on_usage_window=True).action == "fallthrough"
    settled = _settle(agent, classified, on_usage_window=True)
    assert settled.action == "return"
    assert settled.result == {"final_response": None, "terminal": True}


@pytest.mark.parametrize(
    "reason,extra_ctx",
    [
        (FailoverReason.billing, {"google_error_kind": "not_entitled", "hook_declines_fallback": True}),
        (FailoverReason.region_blocked, {"google_error_kind": "unsupported_location", "hook_declines_fallback": True}),
        (FailoverReason.model_not_found, {"google_error_kind": "model_unavailable", "hook_declines_fallback": True}),
        (FailoverReason.rate_limit, {"google_error_kind": "rate_limited", "hook_declines_fallback": True}),
        (FailoverReason.content_policy_blocked, {"hook_declines_fallback": True}),
    ],
)
def test_non_quota_hook_vetoes_stay_fail_closed_even_when_opt_in_enabled(reason, extra_ctx):
    agent = _FakeAgent()
    classified = ClassifiedError(
        reason=reason,
        status_code=403,
        provider="google-ai-ultra",
        model="gemini-4-carbon",
        message="blocked",
        retryable=False,
        should_fallback=False,
        error_context=extra_ctx,
    )
    assert _route(agent, classified, on_usage_window=True).action == "fallthrough"
    assert agent.calls == []
    settled = _settle(agent, classified, on_usage_window=True)
    assert settled.action == "return"
    assert agent.calls == []


def test_credential_scope_skips_same_provider_sibling_model_but_allows_distinct_providers():
    agent = _FakeAgent(provider="google-ai-ultra", model="gemini-4-carbon")
    same_provider_fb = {"provider": "google-ai-ultra", "model": "gemini-4-neon"}
    api_key_fb = {"provider": "gemini", "model": "gemini-4-carbon"}
    nous_fb = {"provider": "nous", "model": "google/gemini-4-carbon"}

    with patch("agent.chat_completion_helpers._candidate_pool_exhausted", return_value=False), patch(
        "agent.chat_completion_helpers._fallback_entry_unavailable_without_network", return_value=None
    ):
        # Default MODEL scope keeps sibling model on the same provider.
        assert not _should_skip_fallback_candidate(
            agent, same_provider_fb, ("google-ai-ultra", "gemini-4-neon", ""),
            "google-ai-ultra", "gemini-4-neon", set(),
        )
        # CREDENTIAL scope skips sibling model sharing the exhausted Google AI Ultra account.
        assert _should_skip_fallback_candidate(
            agent, same_provider_fb, ("google-ai-ultra", "gemini-4-neon", ""),
            "google-ai-ultra", "gemini-4-neon", set(), failure_scope=FailureScope.CREDENTIAL,
        )
        # Distinct providers (Gemini API key and Nous Portal) remain eligible.
        assert not _should_skip_fallback_candidate(
            agent, api_key_fb, ("gemini", "gemini-4-carbon", ""),
            "gemini", "gemini-4-carbon", set(), failure_scope=FailureScope.CREDENTIAL,
        )
        assert not _should_skip_fallback_candidate(
            agent, nous_fb, ("nous", "google/gemini-4-carbon", ""),
            "nous", "google/gemini-4-carbon", set(), failure_scope=FailureScope.CREDENTIAL,
        )


def test_auxiliary_error_policy_honors_on_usage_window():
    err = _FakeApiError(429, "monthly allowance reached")
    quota_verdict = _ultra_allowance_verdict()
    non_quota_verdict = ClassifiedError(
        reason=FailoverReason.billing,
        status_code=403,
        provider="google-ai-ultra",
        model="gemini-4-carbon",
        message="not entitled",
        retryable=False,
        should_fallback=False,
        error_context={"google_error_kind": "not_entitled", "hook_declines_fallback": True},
    )

    with patch("hermes_cli.config.load_config", return_value={"fallback": {"on_usage_window": False}}):
        assert fallback_label(Failure(err, quota_verdict)) is None

    with patch("hermes_cli.config.load_config", return_value={"fallback": {"on_usage_window": True}}):
        assert fallback_label(Failure(err, quota_verdict)) == PAYMENT_ERROR
        assert fallback_label(Failure(err, non_quota_verdict)) is None
