"""Unit tests for the simulated teardown control plane and HTTP API.

Run with:  python -m unittest discover -s tests -v
No third-party test runner is required; Flask is the only dependency.
"""

from __future__ import annotations

import os
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app import create_app  # noqa: E402
from app.controlplane import VOLUME_FINALIZER, DrillControlPlane, Rejection  # noqa: E402


class ControlPlaneTests(unittest.TestCase):
    def setUp(self) -> None:
        self.plane = DrillControlPlane(namespace="drill-preview")

    # -- basic teardown ---------------------------------------------------
    def test_reset_during_list_discards_stale_response(self) -> None:
        self.plane.start_teardown()
        self.plane.report_volume_cleanup("load-test-batch")
        result: dict = {}

        def worker() -> None:
            result["value"] = self.plane.list_jobs(delay_ms=300)

        thread = threading.Thread(target=worker)
        thread.start()
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline and not self._has_active_list():
            time.sleep(0.01)
        self.plane.reset()
        thread.join(timeout=5)
        payload = result["value"]
        self.assertFalse(payload["observation"]["trusted"])
        state = self.plane.state()
        self.assertEqual(state["namespace"]["phase"], "Active")
        self.assertIsNone(state["last_observation"])

    def test_configmaps_are_removed_even_when_extension_offline(self) -> None:
        self.plane.set_extension_online(False)
        state = self.plane.start_teardown()
        self.assertEqual(state["counts"]["configmaps"], 0)
        self.assertEqual(state["counts"]["jobs"], 2)
        self.assertEqual(state["namespace"]["phase"], "Terminating")
        for job in state["jobs"]:
            self.assertEqual(job["status"], "pending_verification")
        codes = {reason["code"] for reason in state["blocking_reasons"]}
        self.assertIn("extension_offline", codes)
        self.assertIn("jobs_pending_verification", codes)

    def test_new_resources_rejected_during_teardown(self) -> None:
        self.plane.start_teardown()
        with self.assertRaises(Rejection) as ctx:
            self.plane.create_resource("ConfigMap", "late-config")
        self.assertEqual(ctx.exception.status, 403)
        self.assertEqual(ctx.exception.reason, "NamespaceTerminating")
        with self.assertRaises(Rejection):
            self.plane.create_resource("Job", "late-job")
        self.assertEqual(self.plane.state()["counts"]["configmaps"], 0)

    def test_creation_allowed_before_teardown(self) -> None:
        state = self.plane.create_resource(
            "Job", "extra-job", finalizer=True
        )
        self.assertEqual(state["counts"]["jobs"], 3)

    # -- finalizer gating -------------------------------------------------
    def test_finalizer_job_requires_volume_cleanup_before_delete(self) -> None:
        state = self.plane.start_teardown()
        names = {job["name"] for job in state["jobs"]}
        self.assertEqual(names, {"load-test-batch"})
        job = state["jobs"][0]
        self.assertEqual(job["status"], "terminating_awaiting_volume")
        self.assertIn(VOLUME_FINALIZER, job["finalizers"])
        # Deleting the namespace must not have happened.
        self.assertEqual(state["namespace"]["phase"], "Terminating")

        state = self.plane.report_volume_cleanup("load-test-batch")
        self.assertEqual(state["counts"]["jobs"], 0)
        # An empty list is still required before the namespace can go.
        self.assertEqual(state["namespace"]["phase"], "Terminating")
        self.assertEqual(
            [reason["code"] for reason in state["blocking_reasons"]],
            ["jobs_unverified"],
        )

        self.plane.list_jobs()
        self.assertEqual(self.plane.state()["namespace"]["phase"], "Deleted")

    def test_volume_cleanup_report_while_extension_offline(self) -> None:
        self.plane.start_teardown()
        self.plane.set_extension_online(False)
        state = self.plane.report_volume_cleanup("load-test-batch")
        self.assertEqual(state["counts"]["jobs"], 1)
        job = state["jobs"][0]
        self.assertTrue(job["volume_cleanup_reported"])
        self.assertIn(VOLUME_FINALIZER, job["finalizers"])
        self.assertEqual(job["status"], "pending_verification")

        self.plane.set_extension_online(True)
        state = self.plane.state()
        # Recovered API processes the pending finalizer removal immediately.
        self.assertEqual(state["counts"]["jobs"], 0)
        self.assertEqual(state["namespace"]["phase"], "Terminating")

    # -- trusted listing / late empty list --------------------------------
    def test_late_empty_list_after_offline_is_not_trusted(self) -> None:
        self.plane.start_teardown()
        # Get the finalizer Job out of the way first so the in-flight list can
        # legitimately come back empty; the empty response itself is the trap.
        self.plane.report_volume_cleanup("load-test-batch")
        self.assertEqual(self.plane.state()["counts"]["jobs"], 0)

        result: dict = {}
        error: dict = {}

        def worker() -> None:
            try:
                result["value"] = self.plane.list_jobs(delay_ms=400)
            except Rejection as exc:  # pragma: no cover - not expected here
                error["value"] = exc

        thread = threading.Thread(target=worker)
        thread.start()
        # Ensure the request has entered the simulated network wait.
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            with self.plane._lock:
                if self.plane._active_lists:
                    break
            time.sleep(0.01)
        else:  # pragma: no cover - defensive
            self.fail("list request never started")

        self.plane.set_extension_online(False)
        thread.join(timeout=5)
        self.assertFalse(thread.is_alive())
        self.assertNotIn("value", error)

        payload = result["value"]
        self.assertEqual(payload["items"], [])
        self.assertFalse(payload["observation"]["trusted"])
        self.assertTrue(payload["observation"]["stale_reasons"])

        state = self.plane.state()
        self.assertEqual(state["namespace"]["phase"], "Terminating")
        self.assertFalse(state["jobs_confirmation"]["confirmed"])
        codes = [reason["code"] for reason in state["blocking_reasons"]]
        self.assertIn("extension_offline", codes)

        # After recovery, the stale empty list is still not evidence; a fresh
        # list is required.
        state = self.plane.set_extension_online(True)
        self.assertEqual(state["namespace"]["phase"], "Terminating")
        self.assertFalse(state["jobs_confirmation"]["confirmed"])
        codes = [reason["code"] for reason in state["blocking_reasons"]]
        self.assertIn("jobs_unverified", codes)

        self.plane.list_jobs()
        self.assertEqual(self.plane.state()["namespace"]["phase"], "Deleted")

    def test_empty_list_before_teardown_does_not_delete_namespace(self) -> None:
        self.plane.list_jobs()
        self.assertEqual(self.plane.state()["namespace"]["phase"], "Active")

    def test_list_rejected_while_offline(self) -> None:
        self.plane.start_teardown()
        self.plane.set_extension_online(False)
        with self.assertRaises(Rejection) as ctx:
            self.plane.list_jobs()
        self.assertEqual(ctx.exception.status, 503)

    def test_empty_result_with_pending_cleanup_is_not_confirmed(self) -> None:
        # A Job can vanish because volume cleanup completed while a list was
        # pending; the empty response alone must not bypass the confirmation.
        self.plane.start_teardown()
        self.assertEqual(self.plane.state()["counts"]["jobs"], 1)
        self.plane.report_volume_cleanup("load-test-batch")
        self.assertFalse(self.plane.state()["jobs_confirmation"]["confirmed"])

    def test_explicit_delete_is_blocked_with_reasons(self) -> None:
        self.plane.start_teardown()
        with self.assertRaises(Rejection) as ctx:
            self.plane.attempt_namespace_delete()
        self.assertEqual(ctx.exception.reason, "NamespaceBlocked")
        self.assertTrue(ctx.exception.extra["blocking_reasons"])
        self.assertEqual(self.plane.state()["namespace"]["phase"], "Terminating")

    def test_explicit_delete_succeeds_once_ready(self) -> None:
        self.plane.start_teardown()
        self.plane.report_volume_cleanup("load-test-batch")
        self.plane.list_jobs()
        # The controller already deletes on confirmation; a second attempt is
        # idempotently reported as already deleted.
        with self.assertRaises(Rejection) as ctx:
            self.plane.attempt_namespace_delete()
        self.assertEqual(ctx.exception.reason, "AlreadyDeleted")

    # -- concurrency ------------------------------------------------------
    def test_actions_during_delayed_list_are_not_blocked(self) -> None:
        self.plane.start_teardown()
        done = threading.Event()
        timings: dict = {}

        def lister() -> None:
            self.plane.list_jobs(delay_ms=500)
            done.set()

        thread = threading.Thread(target=lister)
        thread.start()
        while not self._has_active_list():
            time.sleep(0.01)

        start = time.monotonic()
        self.plane.set_extension_online(False)
        self.plane.set_extension_online(True)
        timings["elapsed"] = time.monotonic() - start
        self.assertLess(timings["elapsed"], 0.4)
        thread.join(timeout=5)
        self.assertTrue(done.is_set())

    def _has_active_list(self) -> bool:
        with self.plane._lock:
            return bool(self.plane._active_lists)


class HttpApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.app = create_app(DrillControlPlane(namespace="drill-preview"))
        self.client = self.app.test_client()

    def test_index_renders(self) -> None:
        res = self.client.get("/")
        self.assertEqual(res.status_code, 200)
        self.assertIn("清退演练", res.get_data(as_text=True))

    def test_end_to_end_http_flow(self) -> None:
        self.assertEqual(self.client.get("/api/state").get_json()["namespace"]["phase"], "Active")
        self.assertEqual(self.client.post("/api/teardown").status_code, 200)
        rej = self.client.post(
            "/api/resources", json={"kind": "ConfigMap", "name": "nope"}
        )
        self.assertEqual(rej.status_code, 403)

        self.assertEqual(
            self.client.post("/api/jobs/list", json={"delay_ms": 0}).status_code, 200
        )
        self.assertEqual(
            self.client.post(
                "/api/jobs/load-test-batch/volume-cleanup"
            ).status_code,
            200,
        )
        listed = self.client.post("/api/jobs/list", json={"delay_ms": 0}).get_json()
        self.assertTrue(listed["observation"]["trusted"])
        state = self.client.get("/api/state").get_json()
        self.assertEqual(state["namespace"]["phase"], "Deleted")

    def test_validation_and_errors(self) -> None:
        self.assertEqual(
            self.client.post("/api/jobs/list", json={"delay_ms": -1}).status_code, 400
        )
        self.assertEqual(
            self.client.post("/api/jobs/list", json={"delay_ms": "slow"}).status_code,
            400,
        )
        self.assertEqual(
            self.client.post("/api/extension", json={"online": "yes"}).status_code, 400
        )
        res = self.client.post("/api/resources", json={"kind": "Pod", "name": "x"})
        self.assertEqual(res.status_code, 400)
        res = self.client.post(
            "/api/resources", json={"kind": "ConfigMap", "name": "Bad_Name"}
        )
        self.assertEqual(res.status_code, 400)
        res = self.client.post("/api/jobs/ghost/volume-cleanup")
        self.assertEqual(res.status_code, 404)

    def test_delayed_list_over_http_is_untrusted_after_offline_flip(self) -> None:
        self.client.post("/api/teardown")
        self.client.post("/api/jobs/load-test-batch/volume-cleanup")
        result: dict = {}

        def lister() -> None:
            result["res"] = self.client.post("/api/jobs/list", json={"delay_ms": 300})

        thread = threading.Thread(target=lister)
        thread.start()
        time.sleep(0.12)
        self.client.post("/api/extension", json={"online": False})
        thread.join(timeout=5)
        payload = result["res"].get_json()
        self.assertFalse(payload["observation"]["trusted"])
        self.assertEqual(payload["items"], [])
        state = self.client.get("/api/state").get_json()
        self.assertNotEqual(state["namespace"]["phase"], "Deleted")
        self.assertFalse(state["jobs_confirmation"]["confirmed"])


class ConfigMapEditingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.plane = DrillControlPlane(namespace="drill-preview")

    def test_set_and_delete_configmap_keys(self) -> None:
        state = self.plane.set_configmap_key("app-config", "NEW_KEY", "v1")
        cm = next(item for item in state["configmaps"] if item["name"] == "app-config")
        self.assertEqual(cm["data"]["NEW_KEY"], "v1")
        self.assertIn("NEW_KEY", cm["keys"])

        state = self.plane.set_configmap_key("app-config", "NEW_KEY", "v2")
        cm = next(item for item in state["configmaps"] if item["name"] == "app-config")
        self.assertEqual(cm["data"]["NEW_KEY"], "v2")

        state = self.plane.delete_configmap_key("app-config", "NEW_KEY")
        cm = next(item for item in state["configmaps"] if item["name"] == "app-config")
        self.assertNotIn("NEW_KEY", cm["data"])

    def test_configmap_key_errors(self) -> None:
        with self.assertRaises(Rejection) as ctx:
            self.plane.delete_configmap_key("app-config", "GHOST")
        self.assertEqual(ctx.exception.status, 404)
        with self.assertRaises(Rejection):
            self.plane.set_configmap_key("ghost-cm", "K", "v")
        with self.assertRaises(Rejection):
            self.plane.set_configmap_key("app-config", " leading", "v")
        with self.assertRaises(Rejection):
            self.plane.set_configmap_key("app-config", "K", 123)  # type: ignore[arg-type]

    def test_configmap_editing_rejected_during_teardown(self) -> None:
        # During teardown the ConfigMap is deleted first, so editing is a 404;
        # a freshly created ConfigMap cannot exist because admission is 403.
        self.plane.start_teardown()
        with self.assertRaises(Rejection) as ctx:
            self.plane.set_configmap_key("app-config", "K", "v")
        self.assertEqual(ctx.exception.status, 404)
        with self.assertRaises(Rejection) as ctx:
            self.plane.create_resource("ConfigMap", "late")
        self.assertEqual(ctx.exception.status, 403)


class VolumeJobEnvTests(unittest.TestCase):
    def setUp(self) -> None:
        self.plane = DrillControlPlane(namespace="drill-preview")

    def _preview(self, keys):
        return self.plane.preview_job_env("app-config", keys)

    def test_preview_resolves_live_values(self) -> None:
        preview = self._preview(["LOG_LEVEL", "DRAIN_MODE"])
        self.assertEqual(
            preview["values"],
            {"LOG_LEVEL": "info", "DRAIN_MODE": "graceful"},
        )

    def test_preview_rejects_missing_key(self) -> None:
        with self.assertRaises(Rejection) as ctx:
            self._preview(["LOG_LEVEL", "GHOST"])
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.reason, "ConfigMapKeyMissing")
        self.assertEqual(ctx.exception.extra["missing_keys"], ["GHOST"])

    def test_preview_rejects_empty_or_duplicate_keys(self) -> None:
        with self.assertRaises(Rejection):
            self.plane.preview_job_env("app-config", [])
        with self.assertRaises(Rejection):
            self.plane.preview_job_env("app-config", ["LOG_LEVEL", "LOG_LEVEL"])

    def test_create_volume_job_stores_snapshot(self) -> None:
        preview = self._preview(["LOG_LEVEL", "FEATURE_PREVIEW"])
        state = self.plane.create_volume_job(
            "load-test-canary",
            "app-config",
            preview["keys"],
            preview["values"],
        )
        job = next(item for item in state["jobs"] if item["name"] == "load-test-canary")
        self.assertIn(VOLUME_FINALIZER, job["finalizers"])
        self.assertEqual(job["env_configmap"], "app-config")
        self.assertEqual(
            job["env"],
            {"LOG_LEVEL": "info", "FEATURE_PREVIEW": "on"},
        )

    def test_selected_key_changed_blocks_creation(self) -> None:
        preview = self._preview(["LOG_LEVEL"])
        self.plane.set_configmap_key("app-config", "LOG_LEVEL", "debug")
        with self.assertRaises(Rejection) as ctx:
            self.plane.create_volume_job(
                "load-test-canary", "app-config", preview["keys"], preview["values"]
            )
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.reason, "EnvPreviewStale")
        self.assertEqual(ctx.exception.extra["changed_keys"], ["LOG_LEVEL"])
        self.assertEqual(ctx.exception.extra["current_values"], {"LOG_LEVEL": "debug"})
        self.assertNotIn("load-test-canary", self.plane.state()["jobs"])

    def test_selected_key_deleted_blocks_creation(self) -> None:
        preview = self._preview(["LOG_LEVEL"])
        self.plane.delete_configmap_key("app-config", "LOG_LEVEL")
        with self.assertRaises(Rejection) as ctx:
            self.plane.create_volume_job(
                "load-test-canary", "app-config", preview["keys"], preview["values"]
            )
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.extra["missing_keys"], ["LOG_LEVEL"])
        self.assertNotIn("load-test-canary", self.plane.state()["jobs"])

    def test_unselected_key_change_still_allows_previewed_values(self) -> None:
        preview = self._preview(["LOG_LEVEL"])
        # Only an unselected key changes; the previewed selected key is intact.
        self.plane.set_configmap_key("app-config", "DRAIN_MODE", "immediate")
        state = self.plane.create_volume_job(
            "load-test-canary", "app-config", preview["keys"], preview["values"]
        )
        job = next(item for item in state["jobs"] if item["name"] == "load-test-canary")
        self.assertEqual(job["env"], {"LOG_LEVEL": "info"})

    def test_preview_payload_must_match_selected_keys(self) -> None:
        preview = self._preview(["LOG_LEVEL"])
        with self.assertRaises(Rejection):
            self.plane.create_volume_job(
                "load-test-canary",
                "app-config",
                ["LOG_LEVEL", "DRAIN_MODE"],
                preview["values"],
            )

    def test_snapshot_survives_later_edits_and_configmap_deletion(self) -> None:
        preview = self._preview(["LOG_LEVEL", "DRAIN_MODE"])
        self.plane.create_volume_job(
            "load-test-canary", "app-config", preview["keys"], preview["values"]
        )
        self.plane.set_configmap_key("app-config", "LOG_LEVEL", "debug")
        self.plane.delete_configmap_key("app-config", "DRAIN_MODE")
        job = next(
            item
            for item in self.plane.state()["jobs"]
            if item["name"] == "load-test-canary"
        )
        self.assertEqual(
            job["env"],
            {"LOG_LEVEL": "info", "DRAIN_MODE": "graceful"},
        )

        # Teardown deletes the ConfigMap immediately; the Job still carries the
        # original values while it waits for volume cleanup.
        state = self.plane.start_teardown()
        self.assertEqual(state["counts"]["configmaps"], 0)
        job = next(
            item
            for item in state["jobs"]
            if item["name"] == "load-test-canary"
        )
        self.assertEqual(
            job["env"],
            {"LOG_LEVEL": "info", "DRAIN_MODE": "graceful"},
        )
        self.assertEqual(job["status"], "terminating_awaiting_volume")

        # Even after the Job is reported and removed, the same drill shows the
        # snapshot remained available right up until deletion.
        self.plane.report_volume_cleanup("load-test-batch")
        self.plane.report_volume_cleanup("load-test-canary")
        state = self.plane.state()
        self.assertNotIn(
            "load-test-canary", {job["name"] for job in state["jobs"]}
        )

    def test_volume_job_creation_refused_during_teardown(self) -> None:
        preview = self._preview(["LOG_LEVEL"])
        self.plane.start_teardown()
        with self.assertRaises(Rejection) as ctx:
            self.plane.create_volume_job(
                "late-job", "app-config", preview["keys"], preview["values"]
            )
        self.assertEqual(ctx.exception.status, 403)


class HttpApiVolumeJobTests(unittest.TestCase):
    def setUp(self) -> None:
        self.app = create_app(DrillControlPlane(namespace="drill-preview"))
        self.client = self.app.test_client()

    def test_configmap_key_endpoints_over_http(self) -> None:
        res = self.client.post(
            "/api/configmaps/app-config/keys",
            json={"key": "NEW_KEY", "value": "v1"},
        )
        self.assertEqual(res.status_code, 200)
        cm = next(
            item for item in res.get_json()["configmaps"] if item["name"] == "app-config"
        )
        self.assertEqual(cm["data"]["NEW_KEY"], "v1")

        res = self.client.post(
            "/api/configmaps/app-config/keys/delete", json={"key": "NEW_KEY"}
        )
        self.assertEqual(res.status_code, 200)
        cm = next(
            item for item in res.get_json()["configmaps"] if item["name"] == "app-config"
        )
        self.assertNotIn("NEW_KEY", cm["data"])

        self.assertEqual(
            self.client.post(
                "/api/configmaps/app-config/keys", json={"key": "K"}
            ).status_code,
            400,
        )
        self.assertEqual(
            self.client.post(
                "/api/configmaps/ghost/keys", json={"key": "K", "value": "v"}
            ).status_code,
            404,
        )

    def test_preview_and_confirm_flow_over_http(self) -> None:
        res = self.client.post(
            "/api/jobs/preview-env",
            json={"configmap": "app-config", "keys": ["LOG_LEVEL"]},
        )
        self.assertEqual(res.status_code, 200)
        preview = res.get_json()

        # Stale preview after a selected-key edit is refused; nothing created.
        self.client.post(
            "/api/configmaps/app-config/keys",
            json={"key": "LOG_LEVEL", "value": "debug"},
        )
        res = self.client.post(
            "/api/jobs/volume",
            json={
                "name": "load-test-canary",
                "configmap": "app-config",
                "keys": preview["keys"],
                "preview": preview["values"],
            },
        )
        self.assertEqual(res.status_code, 409)
        self.assertEqual(res.get_json()["reason"], "EnvPreviewStale")
        state = self.client.get("/api/state").get_json()
        self.assertNotIn("load-test-canary", {j["name"] for j in state["jobs"]})

        # Re-preview, then confirm with the fresh values.
        preview = self.client.post(
            "/api/jobs/preview-env",
            json={"configmap": "app-config", "keys": ["LOG_LEVEL"]},
        ).get_json()
        res = self.client.post(
            "/api/jobs/volume",
            json={
                "name": "load-test-canary",
                "configmap": "app-config",
                "keys": preview["keys"],
                "preview": preview["values"],
            },
        )
        self.assertEqual(res.status_code, 200)
        job = next(
            item
            for item in res.get_json()["jobs"]
            if item["name"] == "load-test-canary"
        )
        self.assertEqual(job["env"], {"LOG_LEVEL": "debug"})

    def test_missing_key_preview_returns_409_over_http(self) -> None:
        res = self.client.post(
            "/api/jobs/preview-env",
            json={"configmap": "app-config", "keys": ["GHOST"]},
        )
        self.assertEqual(res.status_code, 409)
        self.assertEqual(res.get_json()["reason"], "ConfigMapKeyMissing")

    def test_snapshot_queryable_after_configmap_gone_over_http(self) -> None:
        preview = self.client.post(
            "/api/jobs/preview-env",
            json={"configmap": "app-config", "keys": ["LOG_LEVEL", "DRAIN_MODE"]},
        ).get_json()
        self.client.post(
            "/api/jobs/volume",
            json={
                "name": "load-test-canary",
                "configmap": "app-config",
                "keys": preview["keys"],
                "preview": preview["values"],
            },
        )
        state = self.client.post("/api/teardown").get_json()
        self.assertEqual(state["counts"]["configmaps"], 0)
        job = next(
            item
            for item in state["jobs"]
            if item["name"] == "load-test-canary"
        )
        self.assertEqual(
            job["env"], {"LOG_LEVEL": "info", "DRAIN_MODE": "graceful"}
        )


if __name__ == "__main__":
    unittest.main()
