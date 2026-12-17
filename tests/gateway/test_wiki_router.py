import ast
import asyncio
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import crew.wiki
from fastapi import Depends, FastAPI
from httpx import ASGITransport, AsyncClient
import pytest
from starlette.testclient import TestClient

from crew.app import build_app
from crew.features import RouteContribution, RouteRegistry
from crew.gateway.app import make_route_gate
from crew.gateway.server import create_app
from crew.gateway.routers.wiki import create_wiki_router
from crew.state.config import Config
from crew.wiki.schemas import IngestResult
from crew.gateway.auth import AccountContext
from crew.features import FeatureGeneration, FeatureScope, ServiceRegistry
from crew.wiki.service import KNOWLEDGE_SERVICE_KEY

OWNER = "A:uid-a"


def _client(tmp_path, wiki_config=None):
    os.environ["CREW_HOME"] = str(tmp_path / ".crew")
    crew_home = tmp_path / ".crew"
    config = Config(
        api_key="",
        db_path=str(crew_home / "crew_data" / "crew.db"),
        memory_db_path=str(crew_home / "crew_data" / "memory.db"),
        log_level="INFO",
    )
    if wiki_config is not None:
        # wiki 配置在 build_app 装配 Feature 时解析，必须在构建前传入
        config.wiki_config = wiki_config
    app = build_app(config=config, enable_team=False)
    return TestClient(create_app(crew=app)), app


def _router_app(router):
    app = FastAPI()

    @app.middleware("http")
    async def attach_test_account(request, call_next):
        request.state.account = AccountContext("A:uid-a", is_local=True)
        return await call_next(request)

    app.include_router(router)
    return app


class _RegistryPlugins:
    def __init__(self, registry):
        self.registry = registry

    def acquire_service_lease(self, key, *, label="service-request", generation=None):
        return self.registry.acquire_lease(
            key,
            label=label,
            generation=generation,
        )

    def resolve_service(self, key, default=None):
        return self.registry.get(key, default=default)


class _QueryService:
    def __init__(self, answer):
        self.answer = answer

    def query(self, question, owner_account_id, kb_id="default"):
        return {"answer": self.answer, "pages": []}


def test_wiki_gateway_is_503_for_every_knowledge_endpoint_when_feature_is_inactive():
    registry = ServiceRegistry()
    scope = FeatureScope(FeatureGeneration("product.wiki", 1))
    registry.register(scope, KNOWLEDGE_SERVICE_KEY, _QueryService("inactive"))
    scope.activate()
    scope.begin_draining()
    crew = SimpleNamespace(
        plugins=_RegistryPlugins(registry),
        knowledge_service=None,
        session_store=SimpleNamespace(),
    )
    app = _router_app(create_wiki_router(crew))

    endpoints = [
        ("POST", "/api/wiki/init"),
        ("GET", "/api/wiki/agent-sessions"),
        ("POST", "/api/wiki/agent-session"),
        ("POST", "/api/wiki/confirmations/demo/cancel", {"session_id": "s"}),
        ("GET", "/api/wiki/kbs"),
        ("POST", "/api/wiki/kbs", {}),
        ("DELETE", "/api/wiki/kbs/demo"),
        ("GET", "/api/wiki/vault-documents/Home.md"),
        ("GET", "/api/wiki/pages"),
        ("POST", "/api/wiki/pages", {}),
        ("GET", "/api/wiki/pages/demo"),
        ("PUT", "/api/wiki/pages/demo", {}),
        ("DELETE", "/api/wiki/pages/demo"),
        ("DELETE", "/api/wiki/pages", {}),
        ("GET", "/api/wiki/search?q=test"),
        ("GET", "/api/wiki/sources"),
        ("DELETE", "/api/wiki/sources/demo"),
        ("GET", "/api/wiki/sources/demo/file"),
        ("POST", "/api/wiki/ingest", {"source_id": "demo"}),
        ("POST", "/api/wiki/ingest/cancel", {"source_id": "demo"}),
        ("POST", "/api/wiki/compile"),
        ("GET", "/api/wiki/graph"),
        ("GET", "/api/wiki/query?q=test"),
        ("POST", "/api/wiki/lint"),
        ("POST", "/api/wiki/upload"),
        ("POST", "/api/wiki/capture", {}),
    ]
    with TestClient(app) as client:
        for item in endpoints:
            method, path, *body = item
            response = client.request(method, path, json=body[0] if body else None)
            assert response.status_code == 503, (method, path, response.text)
            assert response.json() == {"ok": False, "error": "Wiki 未启用"}
    asyncio.run(scope.dispose())


def test_wiki_gateway_static_boundary_does_not_import_local_store_or_parser():
    for name in ("wiki.py", "misc.py"):
        path = Path(__file__).parents[2] / "crew" / "gateway" / "routers" / name
        tree = ast.parse(path.read_text(encoding="utf-8"))
        local_imports = [
            node.module or ""
            for node in ast.walk(tree)
            if isinstance(node, ast.ImportFrom)
            and (node.module or "").startswith(("crew.wiki.store", "crew.wiki.parser"))
        ]
        local_imports.extend(
            alias.name
            for node in ast.walk(tree)
            if isinstance(node, ast.Import)
            for alias in node.names
            if alias.name.startswith(("crew.wiki.store", "crew.wiki.parser"))
        )
        assert local_imports == [], f"{path} imports local Wiki storage/parser: {local_imports}"
        source = path.read_text(encoding="utf-8")
        for forbidden in (
            "_wiki_store",
            "_wiki_compiler",
            "_wiki_querier",
            "_wiki_summarizer",
            "wiki_manager",
        ):
            assert forbidden not in source

    gateway_app = Path(__file__).parents[2] / "crew" / "gateway" / "app.py"
    gateway_source = gateway_app.read_text(encoding="utf-8")
    assert "create_wiki_router" not in gateway_source
    assert "gateway.routers.wiki" not in gateway_source

    feature_source = (
        # ADR-0037：wiki 源码位于成员包 packages/crew-wiki，以包自身定位源文件
        Path(crew.wiki.__file__).parent / "feature.py"
    ).read_text(encoding="utf-8")
    assert "create_wiki_router(host)" in feature_source


@pytest.mark.asyncio
async def test_wiki_gateway_resolves_current_service_generation_per_request():
    registry = ServiceRegistry()
    old_scope = FeatureScope(FeatureGeneration("product.wiki", 1))
    old_service = _QueryService("old")
    registry.register(old_scope, KNOWLEDGE_SERVICE_KEY, old_service)
    old_scope.activate()
    crew = SimpleNamespace(plugins=_RegistryPlugins(registry), knowledge_service=None)
    app = _router_app(create_wiki_router(crew))
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        first = await client.get("/api/wiki/query?q=first")
        assert first.status_code == 200
        assert first.json()["answer"] == "old"

        new_scope = FeatureScope(FeatureGeneration("product.wiki", 2))
        new_service = _QueryService("new")
        registry.register(new_scope, KNOWLEDGE_SERVICE_KEY, new_service)
        new_scope.activate()
        second = await client.get("/api/wiki/query?q=second")
        assert second.status_code == 200
        assert second.json()["answer"] == "new"

    await old_scope.dispose()
    await new_scope.dispose()


@pytest.mark.asyncio
async def test_wiki_gateway_does_not_fallback_to_a_different_service_generation():
    registry = ServiceRegistry()
    old_scope = FeatureScope(FeatureGeneration("product.wiki", 1))
    new_scope = FeatureScope(FeatureGeneration("product.wiki", 2))
    registry.register(old_scope, KNOWLEDGE_SERVICE_KEY, _QueryService("old"))
    registry.register(new_scope, KNOWLEDGE_SERVICE_KEY, _QueryService("new"))
    old_scope.activate()
    new_scope.activate()

    crew = SimpleNamespace(plugins=_RegistryPlugins(registry), knowledge_service=None)
    app = _router_app(create_wiki_router(crew))

    # Simulate the Gateway route gate selecting the old generation while a
    # replacement service is already active. The consumer must fail closed,
    # never silently resolve the newer provider.
    @app.middleware("http")
    async def attach_old_route_generation(request, call_next):
        request.state.route_binding = SimpleNamespace(
            # A route can outlive a failed replacement while the matching
            # service generation has already been removed. The consumer must
            # not drift to the currently visible g2 service.
            generation=FeatureGeneration("product.wiki", 3),
        )
        return await call_next(request)

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/api/wiki/query?q=old")

    assert response.status_code == 503
    assert response.json() == {"ok": False, "error": "Wiki 未启用"}
    await old_scope.dispose()
    await new_scope.dispose()


@pytest.mark.asyncio
async def test_wiki_gateway_lease_keeps_old_provider_open_until_inflight_request_finishes():
    class BlockingService:
        def __init__(self):
            self.started = asyncio.Event()
            self.release = asyncio.Event()
            self.close_calls = 0

        async def ingest(self, source_id, owner_account_id, kb_id="default", **kwargs):
            self.started.set()
            await self.release.wait()
            return IngestResult(source_id=source_id)

        def close(self):
            self.close_calls += 1

    registry = ServiceRegistry()
    old_scope = FeatureScope(FeatureGeneration("product.wiki", 1))
    old_service = BlockingService()
    old_scope.register(old_service.close, label="resource:provider")
    registry.register(old_scope, KNOWLEDGE_SERVICE_KEY, old_service)
    old_scope.activate()
    crew = SimpleNamespace(plugins=_RegistryPlugins(registry), knowledge_service=None)
    app = _router_app(create_wiki_router(crew))
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        request = asyncio.create_task(client.post("/api/wiki/ingest", json={"source_id": "s"}))
        await old_service.started.wait()

        new_scope = FeatureScope(FeatureGeneration("product.wiki", 2))
        new_service = _QueryService("new")
        registry.register(new_scope, KNOWLEDGE_SERVICE_KEY, new_service)
        new_scope.activate()
        stop = asyncio.create_task(old_scope.stop(timeout_seconds=None))
        await asyncio.sleep(0)
        assert not stop.done()
        assert old_service.close_calls == 0

        old_service.release.set()
        response = await request
        await stop
        assert response.status_code == 200
        assert old_service.close_calls == 1
        await new_scope.dispose()


@pytest.mark.asyncio
async def test_wiki_ingest_cancel_is_generation_scoped_during_replace():
    class BlockingService:
        def __init__(self):
            self.started = asyncio.Event()
            self.release = asyncio.Event()
            self.close_calls = 0

        async def ingest(self, source_id, owner_account_id, kb_id="default", **kwargs):
            self.started.set()
            await self.release.wait()
            return IngestResult(source_id=source_id)

        def close(self):
            self.close_calls += 1

    services = ServiceRegistry()
    routes = RouteRegistry()
    old_scope = FeatureScope(FeatureGeneration("product.wiki", 1))
    old_service = BlockingService()
    old_scope.register(old_service.close, label="resource:provider")
    services.register(old_scope, KNOWLEDGE_SERVICE_KEY, old_service)
    old_scope.activate()

    crew = SimpleNamespace(
        plugins=_RegistryPlugins(services),
        knowledge_service=None,
        session_store=SimpleNamespace(),
    )
    router = create_wiki_router(crew)
    routes.register(
        old_scope,
        RouteContribution("product.wiki", router),
        label="route:wiki",
    )
    app = FastAPI()

    @app.middleware("http")
    async def attach_test_account(request, call_next):
        request.state.account = AccountContext("A:uid-a", is_local=True)
        return await call_next(request)

    app.include_router(
        router,
        dependencies=[Depends(make_route_gate(routes, "product.wiki"))],
    )
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        ingest = asyncio.create_task(
            client.post("/api/wiki/ingest", json={"source_id": "same-source"})
        )
        await old_service.started.wait()

        stopping = asyncio.create_task(old_scope.stop(timeout_seconds=None))
        await asyncio.sleep(0)
        assert not stopping.done()

        new_scope = FeatureScope(FeatureGeneration("product.wiki", 2))
        services.register(new_scope, KNOWLEDGE_SERVICE_KEY, _QueryService("new"))
        routes.register(
            new_scope,
            RouteContribution("product.wiki", router),
            label="route:wiki",
        )
        new_scope.activate()

        cancelled = await client.post(
            "/api/wiki/ingest/cancel",
            json={"source_id": "same-source"},
        )
        assert cancelled.status_code == 404
        assert cancelled.json() == {
            "ok": False,
            "error": "没有正在进行的 ingest 任务",
        }

        old_service.release.set()
        response = await ingest
        await stopping

    assert response.status_code == 200
    assert old_service.close_calls == 1
    await new_scope.dispose()


def test_wiki_gateway_external_override_is_usable_without_product_record():
    class EmptyPlugins:
        def acquire_service_lease(self, key, *, label="service-request"):
            return None

        def resolve_service(self, key, default=None):
            return default

    external = _QueryService("external")
    crew = SimpleNamespace(plugins=EmptyPlugins(), knowledge_service=external)
    with TestClient(_router_app(create_wiki_router(crew))) as client:
        response = client.get("/api/wiki/query?q=test")
    assert response.status_code == 200
    assert response.json()["answer"] == "external"


def test_wiki_init_and_pages_crud(tmp_path, auth_headers):
    client, app = _client(tmp_path)

    # init
    res = client.post("/api/wiki/init", headers=auth_headers)
    assert res.status_code == 200
    assert res.json()["ok"] is True

    # create
    res = client.post(
        "/api/wiki/pages",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={
            "page_type": "topic",
            "title": "测试主题",
            "content": "测试内容",
            "tags": ["tag1"],
        },
    )
    assert res.status_code == 200
    page = res.json()["page"]
    assert page["title"] == "测试主题"
    page_id = page["id"]

    # list
    res = client.get("/api/wiki/pages", headers=auth_headers)
    assert res.status_code == 200
    assert len(res.json()["pages"]) == 1

    # get
    res = client.get(f"/api/wiki/pages/{page_id}", headers=auth_headers)
    assert res.status_code == 200
    assert res.json()["page"]["content"] == "测试内容"

    # update
    res = client.put(
        f"/api/wiki/pages/{page_id}",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"content": "更新后内容"},
    )
    assert res.status_code == 200
    assert res.json()["page"]["content"] == "更新后内容"

    # search
    res = client.get("/api/wiki/search?q=测试", headers=auth_headers)
    assert res.status_code == 200
    assert len(res.json()["pages"]) == 1

    # delete
    res = client.delete(f"/api/wiki/pages/{page_id}", headers=auth_headers)
    assert res.status_code == 200
    res = client.get(f"/api/wiki/pages/{page_id}", headers=auth_headers)
    assert res.status_code == 404
    base = app._wiki_store._dir(OWNER, "default")
    assert "测试主题" not in (base / "Home.md").read_text(encoding="utf-8")
    assert "测试主题" not in (base / "index.md").read_text(encoding="utf-8")


def test_wiki_rejects_duplicate_title_on_create_and_update(tmp_path, auth_headers):
    client, _app = _client(tmp_path)

    first = client.post(
        "/api/wiki/pages",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"page_type": "topic", "title": "唯一主题", "content": "A"},
    )
    assert first.status_code == 200
    first_id = first.json()["page"]["id"]

    duplicate = client.post(
        "/api/wiki/pages",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"page_type": "topic", "title": "唯一主题", "content": "B"},
    )
    assert duplicate.status_code == 409
    assert duplicate.json()["existing_page_id"] == first_id
    assert len(client.get("/api/wiki/pages", headers=auth_headers).json()["pages"]) == 1

    second = client.post(
        "/api/wiki/pages",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"page_type": "topic", "title": "另一个主题", "content": "C"},
    )
    assert second.status_code == 200
    second_id = second.json()["page"]["id"]

    rename_conflict = client.put(
        f"/api/wiki/pages/{second_id}",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"title": "唯一主题"},
    )
    assert rename_conflict.status_code == 409
    assert rename_conflict.json()["existing_page_id"] == first_id


def test_wiki_allows_same_title_for_source_pages(tmp_path, auth_headers):
    client, _app = _client(tmp_path)

    for source_id in ("src_a", "src_b"):
        response = client.post(
            "/api/wiki/pages",
            headers={**auth_headers, "Content-Type": "application/json"},
            json={
                "page_type": "source",
                "title": "同名来源",
                "content": source_id,
                "sources": [source_id],
            },
        )
        assert response.status_code == 200

    pages = client.get("/api/wiki/pages", headers=auth_headers).json()["pages"]
    assert len(pages) == 2
    assert {page["title"] for page in pages} == {"同名来源"}
    assert len({page["id"] for page in pages}) == 2


@pytest.mark.parametrize(
    "url",
    [
        "/api/wiki/pages?limit=abc",
        "/api/wiki/pages?limit=0",
        "/api/wiki/pages?limit=201",
        "/api/wiki/pages?offset=-1",
        "/api/wiki/search?q=test&top_k=abc",
        "/api/wiki/search?q=test&top_k=0",
        "/api/wiki/search?q=test&top_k=51",
        "/api/wiki/sources?limit=-1",
        "/api/wiki/sources?offset=-1",
        "/api/wiki/pages?kb_id=../escape",
    ],
)
def test_wiki_rejects_invalid_query_params(tmp_path, auth_headers, url):
    client, _app = _client(tmp_path)

    response = client.get(url, headers=auth_headers)

    assert response.status_code == 400
    assert response.json()["detail"]


def test_wiki_page_detail_returns_outgoing_and_incoming_relations(tmp_path, auth_headers):
    client, _app = _client(tmp_path)
    client.post("/api/wiki/init", headers=auth_headers)

    def create(page_type: str, title: str) -> str:
        response = client.post(
            "/api/wiki/pages",
            headers={**auth_headers, "Content-Type": "application/json"},
            json={"page_type": page_type, "title": title, "content": title},
        )
        assert response.status_code == 200
        return response.json()["page"]["id"]

    keyword_id = create("entity", "罗马")
    topic_id = create("topic", "意大利城市旅行")
    source_id = create("source", "意大利旅行行程单")

    response = client.put(
        f"/api/wiki/pages/{keyword_id}",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={
            "relations": [
                {"target_page_id": topic_id, "relation": "part_of"},
            ],
        },
    )
    assert response.status_code == 200
    response = client.put(
        f"/api/wiki/pages/{source_id}",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={
            "relations": [
                {"target_page_id": keyword_id, "relation": "describes"},
            ],
        },
    )
    assert response.status_code == 200

    detail = client.get(f"/api/wiki/pages/{keyword_id}", headers=auth_headers)
    assert detail.status_code == 200
    relations = detail.json()["relation_pages"]
    assert {
        (item["id"], item["relation"], item["direction"])
        for item in relations
    } == {
        (topic_id, "part_of", "outgoing"),
        (source_id, "describes", "incoming"),
    }


def test_wiki_agent_session_is_preset_and_isolated_per_kb(tmp_path, auth_headers):
    client, app = _client(tmp_path)

    first = client.post("/api/wiki/agent-session?kb_id=project_a", headers=auth_headers)
    repeated = client.post("/api/wiki/agent-session?kb_id=project_a", headers=auth_headers)
    other = client.post("/api/wiki/agent-session?kb_id=project_b", headers=auth_headers)

    assert first.status_code == 200
    assert first.json()["session_id"] == repeated.json()["session_id"]
    assert first.json()["session_id"] != other.json()["session_id"]
    assert first.json()["kb_id"] == "project_a"

    cfg = app.session_store.get_agent_config(
        first.json()["session_id"], owner_account_id=OWNER
    )
    assert cfg["preset_agent_type"] == "Wiki"
    assert cfg["wiki_agent_session"] is True
    assert cfg["wiki_kb_id"] == "project_a"


def test_wiki_agent_session_force_new_and_history(tmp_path, auth_headers):
    client, _app = _client(tmp_path)

    first = client.post("/api/wiki/agent-session?kb_id=project_a", headers=auth_headers)
    second = client.post(
        "/api/wiki/agent-session?kb_id=project_a&force_new=true",
        headers=auth_headers,
    )
    client.post("/api/wiki/agent-session?kb_id=project_b", headers=auth_headers)

    assert first.status_code == 200
    assert second.status_code == 200
    assert first.json()["session_id"] != second.json()["session_id"]

    history = client.get("/api/wiki/agent-sessions?kb_id=project_a", headers=auth_headers)
    assert history.status_code == 200
    data = history.json()
    assert data["kb_id"] == "project_a"
    assert {item["session_id"] for item in data["sessions"]} == {
        first.json()["session_id"],
        second.json()["session_id"],
    }
    assert all(item["workspace_id"] == "wiki" for item in data["sessions"])


def test_wiki_agent_session_rejects_unsafe_kb_id(tmp_path, auth_headers):
    client, _app = _client(tmp_path)
    res = client.post("/api/wiki/agent-session?kb_id=../escape", headers=auth_headers)
    assert res.status_code == 400
    assert "kb_id" in res.json()["error"]


def test_wiki_tools_are_exclusive_to_wiki_preset(tmp_path):
    _client_instance, app = _client(tmp_path)
    with patch("crew.app.build_provider_for_profile", return_value=app.provider):
        main_agent = app._make_agent({}, owner_account_id=OWNER)
        wiki_agent = app._make_agent(
            {"wiki_agent_session": True, "preset_agent_type": "Wiki"},
            owner_account_id=OWNER,
        )

    preset = app.agent_presets.resolve("Wiki")
    run_agent_wiki = app._make_subagent(preset.contribution.as_spec())
    main_ceiling = app._single_agent_tool_filter(
        "builtin",
        app.config.access_control.resolve_for("internal"),
        exclude_reserved=False,
    )
    scoped_ceiling = app.capability_profiles.filter_authorized_tools(
        app.registry,
        main_ceiling,
        app.capability_profiles.resolve([]),
    )
    scoped_main_expected = [
        name for name in scoped_ceiling
        if app.registry.get(name).toolset not in app.agent_presets.reserved_toolsets()
    ]
    expected = app._apply_preset_tool_policy(
        scoped_main_expected,
        preset.contribution.as_spec(),
        addition_ceiling=scoped_ceiling,
    )
    child_expected = app._apply_preset_tool_policy(
        app._resolve_subagent_tool_scope(None, None),
        preset.contribution.as_spec(),
        addition_ceiling=app._resolve_subagent_tool_scope(
            None,
            None,
            exclude_reserved=False,
        ),
    )

    assert not any(name.startswith("wiki_") for name in main_agent.tool_filter)
    assert main_agent.context_tags == ()
    assert wiki_agent.tool_filter == expected
    assert run_agent_wiki.tool_filter == child_expected
    assert run_agent_wiki.system_prompt.startswith(wiki_agent.system_prompt)
    assert "不要向用户提问" in run_agent_wiki.system_prompt
    assert run_agent_wiki.enabled_skills == wiki_agent.enabled_skills
    assert run_agent_wiki.context_contributors is wiki_agent.context_contributors
    assert run_agent_wiki.tool_disclosure_mode == wiki_agent.tool_disclosure_mode
    assert "wiki_search" in wiki_agent.tool_filter
    assert "wiki_apply_ingest" in wiki_agent.tool_filter
    assert ("web_search" in wiki_agent.tool_filter) == ("web_search" in scoped_main_expected)
    assert ("web_extract" in wiki_agent.tool_filter) == ("web_extract" in scoped_main_expected)
    assert "terminal" in wiki_agent.tool_filter
    assert "file_read" in wiki_agent.tool_filter
    assert "wiki_compile" not in wiki_agent.tool_filter
    assert "publish_site" not in wiki_agent.tool_filter
    assert "Canvas" not in wiki_agent.tool_filter
    assert wiki_agent.context_contributors is app.context_contributors
    assert wiki_agent.context_tags == ("wiki",)
    # SingleAgent stores the neutral id as a path-safe segment for workspace state.
    assert wiki_agent.agent_id == "subagent_Wiki"
    assert wiki_agent.tool_disclosure_mode == "direct"
    assert "crew-wiki-curator" in (main_agent.disabled_skills or [])
    assert wiki_agent.enabled_skills == ["crew-wiki-curator"]
    assert "crew-wiki-curator" not in (wiki_agent.disabled_skills or [])


def test_legacy_wiki_session_flag_does_not_grant_wiki_tools(tmp_path):
    _client_instance, app = _client(tmp_path)
    with patch("crew.app.build_provider_for_profile", return_value=app.provider):
        agent = app._make_agent(
            {"wiki_agent_session": True},
            owner_account_id=OWNER,
        )

    assert not any(name.startswith("wiki_") for name in agent.tool_filter)
    assert agent.context_tags == ()
    assert agent.tool_disclosure_mode == "progressive"


def test_cancel_confirmation_is_owner_and_session_scoped(tmp_path, auth_headers):
    client, app = _client(tmp_path)
    issued = app.wiki_manager.issue_confirmation(
        "wiki-session",
        action="archive_page",
        kb_id="default",
        payload={"page_id": "p1"},
        summary="归档",
        impact={},
        owner_account_id=OWNER,
    )
    cid = issued["confirmation_id"]
    status_url = f"/api/wiki/confirmations/{cid}"
    assert client.get(status_url, headers=auth_headers).json() == {"pending": True}
    wrong = client.post(
        f"/api/wiki/confirmations/{cid}/cancel",
        json={"session_id": "other-session"},
        headers=auth_headers,
    )
    assert wrong.status_code == 404
    ok = client.post(
        f"/api/wiki/confirmations/{cid}/cancel",
        json={"session_id": "wiki-session"},
        headers=auth_headers,
    )
    assert ok.status_code == 200
    assert ok.json()["cancelled"] is True
    assert client.get(status_url, headers=auth_headers).json() == {"pending": False}


def test_wiki_page_response_includes_source_titles(tmp_path, auth_headers):
    """页面详情/列表/搜索/创建/更新接口应返回 source_id -> title 映射。"""
    client, app = _client(tmp_path)
    from crew.wiki.schemas import RawSource

    # 准备一个 RawSource（与请求使用相同的 owner 与 kb_id）
    app._wiki_store.save_raw(
        RawSource(id="src_doc", title="产品文档.docx", source_type="upload", parsed_path=""),
        owner_account_id=OWNER,
    )
    source_res = client.post(
        "/api/wiki/pages",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={
            "page_type": "source",
            "title": "产品文档摘要",
            "content": "产品文档来源摘要。",
            "sources": ["src_doc"],
        },
    )
    source_page_id = source_res.json()["page"]["id"]

    # 创建引用该 source 的页面
    res = client.post(
        "/api/wiki/pages",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={
            "page_type": "topic",
            "title": "产品分析",
            "content": "基于产品文档整理。",
            "sources": ["src_doc", "src_doc"],
        },
    )
    assert res.status_code == 200
    data = res.json()
    assert data["source_titles"]["src_doc"] == "产品文档.docx"
    page_id = data["page"]["id"]

    # 详情
    res = client.get(f"/api/wiki/pages/{page_id}", headers=auth_headers)
    assert res.json()["source_titles"]["src_doc"] == "产品文档.docx"
    assert res.json()["source_pages"] == [{
        "id": source_page_id,
        "title": "产品文档摘要",
        "page_type": "source",
    }]

    # 列表
    res = client.get("/api/wiki/pages", headers=auth_headers)
    assert res.json()["source_titles"]["src_doc"] == "产品文档.docx"

    # 搜索
    res = client.get("/api/wiki/search?q=产品文档", headers=auth_headers)
    assert res.json()["source_titles"]["src_doc"] == "产品文档.docx"

    # 更新
    res = client.put(
        f"/api/wiki/pages/{page_id}",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"content": "更新后内容"},
    )
    assert res.json()["source_titles"]["src_doc"] == "产品文档.docx"
    assert res.json()["source_pages"][0]["id"] == source_page_id


def test_wiki_page_response_includes_source_files(tmp_path, auth_headers):
    """页面详情/列表/搜索/创建/更新接口应返回 source_id -> 原始文件元信息映射。"""
    client, app = _client(tmp_path)
    from crew.wiki.schemas import RawSource

    original = tmp_path / "product.docx"
    original.write_bytes(b"original bytes")

    app._wiki_store.save_raw(
        RawSource(
            id="src_file",
            title="产品文档.docx",
            source_type="upload",
            parsed_path="",
            original_path=str(original),
            file_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            size=len(b"original bytes"),
        ),
        owner_account_id=OWNER,
    )

    res = client.post(
        "/api/wiki/pages",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={
            "page_type": "topic",
            "title": "产品分析",
            "content": "基于产品文档整理。",
            "sources": ["src_file"],
        },
    )
    assert res.status_code == 200
    data = res.json()
    assert "source_files" in data
    assert data["source_files"]["src_file"]["title"] == "产品文档.docx"
    assert data["source_files"]["src_file"]["original_path"] == str(original)
    page_id = data["page"]["id"]

    # 详情
    res = client.get(f"/api/wiki/pages/{page_id}", headers=auth_headers)
    assert res.json()["source_files"]["src_file"]["title"] == "产品文档.docx"

    # 列表
    res = client.get("/api/wiki/pages", headers=auth_headers)
    assert res.json()["source_files"]["src_file"]["title"] == "产品文档.docx"

    # 搜索
    res = client.get("/api/wiki/search?q=产品文档", headers=auth_headers)
    assert res.json()["source_files"]["src_file"]["title"] == "产品文档.docx"


def test_wiki_source_file_download(tmp_path, auth_headers):
    """GET /api/wiki/sources/{source_id}/file 应返回原始文件。"""
    client, app = _client(tmp_path)
    from crew.wiki.schemas import RawSource

    original = tmp_path / "report.pptx"
    original.write_bytes(b"pptx binary content")

    app._wiki_store.save_raw(
        RawSource(
            id="src_pptx",
            title="汇报.pptx",
            source_type="upload",
            parsed_path="",
            original_path=str(original),
            file_type="application/vnd.openxmlformats-officedocument.presentationml.presentation",
            size=len(b"pptx binary content"),
        ),
        owner_account_id=OWNER,
    )

    res = client.get("/api/wiki/sources/src_pptx/file", headers=auth_headers)
    from urllib.parse import unquote

    assert res.status_code == 200
    assert res.content == b"pptx binary content"
    assert res.headers["content-type"] == (
        "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    )
    disposition = unquote(res.headers.get("content-disposition", ""))
    assert "汇报.pptx" in disposition

    # 不存在的 source
    res = client.get("/api/wiki/sources/not_exist/file", headers=auth_headers)
    assert res.status_code == 404


def test_wiki_upload_and_ingest_txt(tmp_path, auth_headers):
    client, app = _client(tmp_path)
    app._wiki_summarizer.maybe_refresh = AsyncMock(
        side_effect=AssertionError("上传接口不得隐式调用 LLM 摘要")
    )

    res = client.post(
        "/api/wiki/upload",
        headers=auth_headers,
        data={},
        files={"file": ("note.txt", b"hello world", "text/plain")},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is True
    source_id = data["source_id"]
    app._wiki_summarizer.maybe_refresh.assert_not_awaited()

    res = client.post(
        "/api/wiki/ingest",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"source_id": source_id},
    )
    assert res.status_code == 200
    assert res.json()["ok"] is True


def test_wiki_upload_with_kb_id(tmp_path, auth_headers):
    client, _app = _client(tmp_path)

    res = client.post(
        "/api/wiki/upload?kb_id=interview",
        headers=auth_headers,
        data={},
        files={"file": ("interview.md", "# 面试问题\n\nQ1".encode("utf-8"), "text/markdown")},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is True

    # 上传会自动创建 interview 知识库目录
    res = client.get("/api/wiki/kbs", headers=auth_headers)
    assert res.status_code == 200
    assert any(kb["id"] == "interview" for kb in res.json()["kbs"])


def test_wiki_upload_rejects_missing_file(tmp_path, auth_headers):
    client, _app = _client(tmp_path)
    res = client.post(
        "/api/wiki/upload",
        headers=auth_headers,
        data={},
    )
    assert res.status_code == 400
    data = res.json()
    assert "file" in data["error"]


def test_wiki_upload_rejects_empty_file(tmp_path, auth_headers):
    client, _app = _client(tmp_path)
    res = client.post(
        "/api/wiki/upload",
        headers=auth_headers,
        data={},
        files={"file": ("empty.txt", b"", "text/plain")},
    )
    assert res.status_code == 400
    assert "空" in res.json()["error"]


def test_wiki_upload_unknown_binary_returns_clear_error(tmp_path, auth_headers):
    client, _app = _client(tmp_path)
    res = client.post(
        "/api/wiki/upload",
        headers=auth_headers,
        data={},
        files={"file": ("data.bin", b"\x00\x01\x02\x03", "application/octet-stream")},
    )
    # 原文件保留为 RawSource，但质量门阻止乱码进入后续 LLM 分析。
    assert res.status_code == 200
    assert res.json()["ok"] is True
    assert res.json()["needs_agent_review"] is True
    assert "二进制" in res.json()["error"]


def test_wiki_upload_parse_failure_returns_needs_agent_review(tmp_path, auth_headers, monkeypatch):
    """文档解析失败时应保存原文件为 raw source，并返回 needs_agent_review 让 Agent 接管。"""
    import crew.wiki.parser as wiki_parser

    def _bad_parse(content, filename):
        raise Exception("expected <class 'openpyxl.styles.fills.Fill'>")

    monkeypatch.setattr(wiki_parser, "parse_document_from_bytes", _bad_parse)

    client, app = _client(tmp_path)
    res = client.post(
        "/api/wiki/upload?kb_id=review",
        headers=auth_headers,
        data={},
        files={
            "file": (
                "weird.xlsx",
                b"fake xlsx bytes",
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
        },
    )
    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is True
    assert data["needs_agent_review"] is True
    assert "expected" in data["error"]
    assert "已交给 Wiki Agent" in data["message"]
    source_id = data["source_id"]

    raw = app._wiki_store.load_raw(source_id, owner_account_id=OWNER, kb_id="review")
    assert raw is not None
    assert raw.parse_status == "failed"
    assert raw.parse_error is not None
    assert raw.original_path
    assert Path(raw.original_path).exists()


def test_wiki_upload_pdf_without_dependency_returns_clear_error(tmp_path, auth_headers, monkeypatch):
    import sys

    monkeypatch.setitem(sys.modules, "fitz", None)
    client, _app = _client(tmp_path)
    res = client.post(
        "/api/wiki/upload",
        headers=auth_headers,
        data={},
        files={"file": ("paper.pdf", b"%PDF-1.4 fake", "application/pdf")},
    )
    assert res.status_code == 400
    data = res.json()
    assert data["error_code"] == "MISSING_DEPENDENCY"
    assert data["dependency"] == "pymupdf"
    assert "wiki" in data["install_command"]
    assert "pymupdf" in data["error"]


def test_wiki_upload_docx_without_dependency_returns_structured_error(tmp_path, auth_headers, monkeypatch):
    import sys

    monkeypatch.setitem(sys.modules, "docx", None)
    client, _app = _client(tmp_path)
    res = client.post(
        "/api/wiki/upload",
        headers=auth_headers,
        data={},
        files={"file": ("report.docx", b"fake docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
    )
    assert res.status_code == 400
    data = res.json()
    assert data["error_code"] == "MISSING_DEPENDENCY"
    assert data["dependency"] == "python-docx"
    assert "wiki" in data["install_command"]


def test_wiki_upload_docx_parses_content(tmp_path, auth_headers):
    client, _app = _client(tmp_path)

    docx = pytest.importorskip("docx")
    from io import BytesIO

    buffer = BytesIO()
    document = docx.Document()
    document.add_heading("面试问题", level=1)
    document.add_paragraph("请介绍你自己。")
    document.save(buffer)
    buffer.seek(0)

    res = client.post(
        "/api/wiki/upload?kb_id=interview",
        headers=auth_headers,
        data={},
        files={"file": ("interview.docx", buffer.read(), "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is True
    assert data["title"] == "interview.docx"

    # 解析后的文本应包含中文内容
    source_id = data["source_id"]
    res = client.post(
        "/api/wiki/ingest?kb_id=interview",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"source_id": source_id},
    )
    assert res.status_code == 200
    result = res.json()
    assert result["ok"] is True


def test_wiki_ingest_with_session_id_accepts_progress_target(tmp_path, auth_headers):
    """POST /api/wiki/ingest 带 session_id 时，应正常完成且不触发 _push_payload_fn 异常。

    注：router 内部通过 asyncio.create_task 推送进度帧，同步 TestClient 无法等待 task
    完成，因此本测试只验证接口契约（返回 200、body 正确），不断言具体帧内容。
    """
    import json
    from crew.core.mocks import FakeProvider
    from crew.core.types import ChatResponse

    client, app = _client(tmp_path)

    # 让 ingest 的 LLM 分析成功返回空结果
    app._wiki_compiler.provider = FakeProvider(
        script=[
            ChatResponse(
                text=json.dumps(
                    {"entities": [], "topics": [], "relationships": []},
                    ensure_ascii=False,
                )
            )
        ]
    )

    # 上传文件
    res = client.post(
        "/api/wiki/upload",
        headers=auth_headers,
        data={},
        files={"file": ("note.txt", b"hello world", "text/plain")},
    )
    assert res.status_code == 200
    source_id = res.json()["source_id"]

    calls: list[dict] = []

    async def _push_payload(session_id: str, payload: dict, owner_account_id: str = "") -> None:
        calls.append({"session_id": session_id, "payload": payload, "owner_account_id": owner_account_id})

    app._push_payload_fn = _push_payload

    res = client.post(
        "/api/wiki/ingest",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"source_id": source_id, "session_id": "sess_progress_1"},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is True
    assert data["source_id"] == source_id
    assert "pages" in data
    # router 在返回前 gather 等待 progress task，因此可以断言推送内容
    #（出口只认 envelope：feature_event 帧原样透传，见 tests/gateway/test_event_passthrough.py）
    assert len(calls) > 0
    assert calls[0]["session_id"] == "sess_progress_1"
    assert calls[0]["payload"]["kind"] == "feature_event"
    body = calls[0]["payload"]["body"]
    assert (body["feature"], body["event"], body["version"]) == ("wiki", "ingest_progress", 1)
    assert body["payload"]["stage"] == "load"


def test_wiki_ingest_without_session_id_does_not_push_progress(tmp_path, auth_headers):
    """POST /api/wiki/ingest 不带 session_id 时，不应触发 _push_payload_fn。"""
    client, app = _client(tmp_path)

    res = client.post(
        "/api/wiki/upload",
        headers=auth_headers,
        data={},
        files={"file": ("note.txt", b"hello world", "text/plain")},
    )
    assert res.status_code == 200
    source_id = res.json()["source_id"]

    pushed: list[dict] = []

    async def _push_payload(session_id: str, payload: dict, owner_account_id: str = "") -> None:
        pushed.append(payload)

    app._push_payload_fn = _push_payload

    res = client.post(
        "/api/wiki/ingest",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"source_id": source_id},
    )
    assert res.status_code == 200
    assert res.json()["ok"] is True
    assert len(pushed) == 0


def test_wiki_lint(tmp_path, auth_headers):
    client, _app = _client(tmp_path)
    res = client.post("/api/wiki/lint", headers=auth_headers)
    assert res.status_code == 200
    assert "issues" in res.json()


def test_wiki_kb_crud(tmp_path, auth_headers):
    client, _app = _client(tmp_path)

    # 首次读取即可获得两个内置库，无需先调用初始化接口。
    res = client.get("/api/wiki/kbs", headers=auth_headers)
    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is True
    assert {kb["id"]: kb["name"] for kb in data["kbs"]} == {
        "default": "我的工作",
        "tutorial": "LLM Wiki 使用教程",
    }

    # create
    res = client.post(
        "/api/wiki/kbs",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"kb_id": "project_a", "name": "Project A"},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is True
    assert data["kb"]["id"] == "project_a"
    assert data["kb"]["name"] == "Project A"

    duplicate = client.post(
        "/api/wiki/kbs",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"kb_id": "project_a", "name": "Duplicate"},
    )
    assert duplicate.status_code == 400

    # cannot create default
    res = client.post(
        "/api/wiki/kbs",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"kb_id": "default"},
    )
    assert res.status_code == 400

    # delete
    res = client.delete("/api/wiki/kbs/project_a", headers=auth_headers)
    assert res.status_code == 200
    res = client.delete("/api/wiki/kbs/project_a", headers=auth_headers)
    assert res.status_code == 404

    # cannot delete default
    res = client.delete("/api/wiki/kbs/default", headers=auth_headers)
    assert res.status_code == 400
    # built-in tutorial is also protected
    res = client.delete("/api/wiki/kbs/tutorial", headers=auth_headers)
    assert res.status_code == 400


def test_delete_and_recreate_same_kb_uses_fresh_wiki_session(tmp_path, auth_headers):
    client, app = _client(tmp_path)
    payload = {"kb_id": "project_a", "name": "Project A"}
    assert client.post(
        "/api/wiki/kbs",
        headers={**auth_headers, "Content-Type": "application/json"},
        json=payload,
    ).status_code == 200
    first = client.post(
        "/api/wiki/agent-session?kb_id=project_a",
        headers=auth_headers,
    ).json()["session_id"]

    deleted = client.delete("/api/wiki/kbs/project_a", headers=auth_headers)

    assert deleted.status_code == 200
    assert deleted.json()["deleted_session_ids"] == [first]
    assert not app.session_store.session_belongs_to(first, OWNER)
    assert client.post(
        "/api/wiki/kbs",
        headers={**auth_headers, "Content-Type": "application/json"},
        json=payload,
    ).status_code == 200
    second = client.post(
        "/api/wiki/agent-session?kb_id=project_a",
        headers=auth_headers,
    ).json()["session_id"]
    assert second != first


def test_vault_root_documents_are_readable_but_path_is_whitelisted(
    tmp_path,
    auth_headers,
):
    client, _app = _client(tmp_path)
    assert client.post("/api/wiki/init", headers=auth_headers).status_code == 200

    home = client.get(
        "/api/wiki/vault-documents/Home.md?kb_id=default",
        headers=auth_headers,
    )
    index = client.get(
        "/api/wiki/vault-documents/index.md?kb_id=default",
        headers=auth_headers,
    )
    forbidden = client.get(
        "/api/wiki/vault-documents/log.md?kb_id=default",
        headers=auth_headers,
    )

    assert home.status_code == 200
    assert home.json()["document"]["name"] == "Home.md"
    assert "# " in home.json()["document"]["content"]
    assert index.status_code == 200
    assert index.json()["document"]["name"] == "index.md"
    assert forbidden.status_code == 400


def test_init_repairs_existing_kb_without_vault_root_documents(
    tmp_path,
    auth_headers,
):
    client, app = _client(tmp_path)
    store = app._wiki_store
    base = store._kb_root(OWNER) / "legacy_kb"
    base.mkdir(parents=True)

    missing = client.get(
        "/api/wiki/vault-documents/Home.md?kb_id=legacy_kb",
        headers=auth_headers,
    )
    assert missing.status_code == 404

    initialized = client.post(
        "/api/wiki/init?kb_id=legacy_kb",
        headers=auth_headers,
    )
    assert initialized.status_code == 200

    home = client.get(
        "/api/wiki/vault-documents/Home.md?kb_id=legacy_kb",
        headers=auth_headers,
    )
    index = client.get(
        "/api/wiki/vault-documents/index.md?kb_id=legacy_kb",
        headers=auth_headers,
    )
    assert home.status_code == 200
    assert index.status_code == 200


def test_wiki_kb_crud_supports_chinese_id(tmp_path, auth_headers):
    client, _app = _client(tmp_path)

    res = client.post(
        "/api/wiki/kbs",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"kb_id": "产品知识库", "name": "产品知识库"},
    )

    assert res.status_code == 200
    data = res.json()
    assert data["kb"]["id"] == "产品知识库"
    assert data["kb"]["name"] == "产品知识库"
    assert Path(data["kb"]["vault_path"]).parts[-2:] == ("wiki_lib", "产品知识库")

    res = client.get("/api/wiki/kbs", headers=auth_headers)
    assert any(kb["id"] == "产品知识库" for kb in res.json()["kbs"])

    res = client.delete("/api/wiki/kbs/产品知识库", headers=auth_headers)
    assert res.status_code == 200


def test_wiki_pages_isolated_by_kb_id(tmp_path, auth_headers):
    client, _app = _client(tmp_path)

    res = client.post("/api/wiki/init?kb_id=default", headers=auth_headers)
    assert res.status_code == 200
    res = client.post("/api/wiki/init?kb_id=project_a", headers=auth_headers)
    assert res.status_code == 200

    # create distinct pages in each KB
    res = client.post(
        "/api/wiki/pages?kb_id=default",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"page_type": "topic", "title": "DefaultOnly", "content": "default content"},
    )
    assert res.status_code == 200
    default_page_id = res.json()["page"]["id"]

    res = client.post(
        "/api/wiki/pages?kb_id=project_a",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"page_type": "topic", "title": "ProjectOnly", "content": "project content"},
    )
    assert res.status_code == 200
    project_page_id = res.json()["page"]["id"]

    # list isolation
    res = client.get("/api/wiki/pages?kb_id=default", headers=auth_headers)
    assert len(res.json()["pages"]) == 1
    assert res.json()["pages"][0]["title"] == "DefaultOnly"
    res = client.get("/api/wiki/pages?kb_id=project_a", headers=auth_headers)
    assert len(res.json()["pages"]) == 1
    assert res.json()["pages"][0]["title"] == "ProjectOnly"

    # get isolation
    res = client.get(f"/api/wiki/pages/{default_page_id}?kb_id=default", headers=auth_headers)
    assert res.status_code == 200
    assert res.json()["page"]["content"] == "default content"
    res = client.get(f"/api/wiki/pages/{default_page_id}?kb_id=project_a", headers=auth_headers)
    assert res.status_code == 404

    res = client.get(f"/api/wiki/pages/{project_page_id}?kb_id=project_a", headers=auth_headers)
    assert res.status_code == 200
    assert res.json()["page"]["content"] == "project content"
    res = client.get(f"/api/wiki/pages/{project_page_id}?kb_id=default", headers=auth_headers)
    assert res.status_code == 404

    # search isolation: results must stay within the requested kb; FTS5 search
    # may surface other pages in the same kb, but must never leak pages from
    # another kb.
    res = client.get("/api/wiki/search?q=DefaultOnly&kb_id=default", headers=auth_headers)
    assert any(p["id"] == default_page_id for p in res.json()["pages"])
    res = client.get("/api/wiki/search?q=DefaultOnly&kb_id=project_a", headers=auth_headers)
    assert not any(p["id"] == default_page_id for p in res.json()["pages"])
    res = client.get("/api/wiki/search?q=ProjectOnly&kb_id=project_a", headers=auth_headers)
    assert any(p["id"] == project_page_id for p in res.json()["pages"])
    res = client.get("/api/wiki/search?q=ProjectOnly&kb_id=default", headers=auth_headers)
    assert not any(p["id"] == project_page_id for p in res.json()["pages"])

    # delete isolation
    res = client.delete(f"/api/wiki/pages/{default_page_id}?kb_id=default", headers=auth_headers)
    assert res.status_code == 200
    res = client.get(f"/api/wiki/pages/{default_page_id}?kb_id=default", headers=auth_headers)
    assert res.status_code == 404
    res = client.get(f"/api/wiki/pages/{project_page_id}?kb_id=project_a", headers=auth_headers)
    assert res.status_code == 200


def test_wiki_graph(tmp_path, auth_headers):
    """GET /api/wiki/graph 返回页面节点与相关关系边。"""
    client, _app = _client(tmp_path)
    client.post("/api/wiki/init", headers=auth_headers)

    # 创建两个互相关联的页面
    res = client.post(
        "/api/wiki/pages",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={
            "page_type": "topic",
            "title": "部署规范",
            "content": "参考 [[CI/CD 流水线]]。",
            "sources": ["upload_abc"],
        },
    )
    assert res.status_code == 200
    deploy_id = res.json()["page"]["id"]

    res = client.post(
        "/api/wiki/pages",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={
            "page_type": "entity",
            "title": "CI/CD 流水线",
            "content": "持续集成与交付。",
        },
    )
    assert res.status_code == 200
    cicd_id = res.json()["page"]["id"]

    res = client.get("/api/wiki/graph", headers=auth_headers)
    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is True
    graph = data["graph"]
    node_ids = {n["id"] for n in graph["nodes"]}
    assert deploy_id in node_ids
    assert cicd_id in node_ids
    assert any(n["id"].startswith("source:") and "upload_abc" in n["id"] for n in graph["nodes"])

    relations = {(e["source"], e["target"], e["relation"]) for e in graph["edges"]}
    assert (deploy_id, cicd_id, "mentions") in relations
    assert any(e["source"] == deploy_id and e["relation"] == "source_of" for e in graph["edges"])


def test_wiki_bulk_delete(tmp_path, auth_headers):
    client, app = _client(tmp_path)
    client.post("/api/wiki/init", headers=auth_headers)

    ids = []
    for title in ("页面 A", "页面 B"):
        res = client.post(
            "/api/wiki/pages",
            headers={**auth_headers, "Content-Type": "application/json"},
            json={"page_type": "topic", "title": title, "content": "x"},
        )
        assert res.status_code == 200
        ids.append(res.json()["page"]["id"])

    res = client.request(
        "DELETE",
        "/api/wiki/pages",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"page_ids": ids},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is True
    assert sorted(data["deleted"]) == sorted(ids)
    assert len(data["failed"]) == 0

    res = client.get("/api/wiki/pages", headers=auth_headers)
    assert len(res.json()["pages"]) == 0
    base = app._wiki_store._dir(OWNER, "default")
    home_text = (base / "Home.md").read_text(encoding="utf-8")
    index_text = (base / "index.md").read_text(encoding="utf-8")
    assert "页面 A" not in home_text
    assert "页面 B" not in home_text
    assert "页面 A" not in index_text
    assert "页面 B" not in index_text




def test_wiki_upload_image_auto_ingests_when_enabled(tmp_path, auth_headers):
    """前端上传图片，默认自动理解并 ingest。"""
    client, app = _client(tmp_path)
    # 默认 config.multimodal.enabled=True, auto_image=True

    fake_result = MagicMock()
    fake_result.pages = [MagicMock(to_dict=lambda: {"title": "猫", "page_type": "entity"})]
    fake_result.issues = []
    app._wiki_compiler.ingest = AsyncMock(return_value=fake_result)

    with patch("crew.wiki.multimodal.describe_media", return_value="图片里有一只猫") as mock_describe:
        res = client.post(
            "/api/wiki/upload",
            headers=auth_headers,
            data={},
            files={"file": ("cat.png", b"fake png", "image/png")},
        )

    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is True
    assert data["source_type"] == "image"
    assert data["ingested"] is True
    assert len(data["pages"]) > 0
    mock_describe.assert_called_once()
    app._wiki_compiler.ingest.assert_awaited_once()


def test_wiki_upload_video_returns_needs_confirmation(tmp_path, auth_headers):
    """前端上传视频默认不自动 ingest，返回需要确认。"""
    client, app = _client(tmp_path)

    res = client.post(
        "/api/wiki/upload",
        headers=auth_headers,
        data={},
        files={"file": ("dog.mp4", b"fake mp4", "video/mp4")},
    )

    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is True
    assert data["source_type"] == "video"
    assert data["ingested"] is False
    assert data["needs_confirmation"] is True


def test_wiki_upload_video_auto_ingests_when_configured(tmp_path, auth_headers):
    """配置 auto_video + video_upload_confirmed 后，前端上传视频自动 ingest。"""
    client, app = _client(
        tmp_path,
        wiki_config={"multimodal": {"auto_video": True, "video_upload_confirmed": True}},
    )

    fake_result = MagicMock()
    fake_result.pages = [MagicMock(to_dict=lambda: {"title": "狗", "page_type": "entity"})]
    fake_result.issues = []
    app._wiki_compiler.ingest = AsyncMock(return_value=fake_result)

    with patch("crew.wiki.multimodal.describe_media", return_value="视频里有一只狗") as mock_describe:
        res = client.post(
            "/api/wiki/upload",
            headers=auth_headers,
            data={},
            files={"file": ("dog.mp4", b"fake mp4", "video/mp4")},
        )

    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is True
    assert data["source_type"] == "video"
    assert data["ingested"] is True
    assert len(data["pages"]) > 0
    mock_describe.assert_called_once()
    app._wiki_compiler.ingest.assert_awaited_once()


def test_wiki_upload_multimodal_disabled_rejects_media(tmp_path, auth_headers):
    """多模态总开关关闭时，上传图片/视频被拒绝。"""
    client, app = _client(tmp_path, wiki_config={"multimodal": {"enabled": False}})

    res = client.post(
        "/api/wiki/upload",
        headers=auth_headers,
        data={},
        files={"file": ("cat.png", b"fake png", "image/png")},
    )

    assert res.status_code == 400
    assert "未启用" in res.json()["error"]


def test_wiki_sources_list_and_status_filter(tmp_path, auth_headers):
    """GET /api/wiki/sources 应列出 raw sources，并支持按 parse_status 过滤。"""
    client, app = _client(tmp_path)
    from crew.wiki.schemas import RawSource

    app._wiki_store.save_raw(
        RawSource(id="src_pending", title="待解析.txt", source_type="upload", parsed_path=""),
        owner_account_id=OWNER,
    )
    app._wiki_store.save_raw(
        RawSource(
            id="src_parsed",
            title="已解析.txt",
            source_type="upload",
            parsed_path="/tmp/x.parsed.md",
            parse_status="parsed",
        ),
        owner_account_id=OWNER,
    )
    app._wiki_store.save_raw(
        RawSource(
            id="src_failed",
            title="失败.txt",
            source_type="upload",
            parsed_path="",
            parse_status="failed",
            parse_error="missing dep",
        ),
        owner_account_id=OWNER,
    )

    res = client.get("/api/wiki/sources", headers=auth_headers)
    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is True
    assert data["total"] == 3
    ids = {s["id"] for s in data["sources"]}
    assert ids == {"src_pending", "src_parsed", "src_failed"}

    res = client.get("/api/wiki/sources?status=parsed", headers=auth_headers)
    assert res.json()["total"] == 1
    assert res.json()["sources"][0]["id"] == "src_parsed"

    res = client.get("/api/wiki/sources?status=failed", headers=auth_headers)
    assert res.json()["total"] == 1
    assert res.json()["sources"][0]["parse_error"] == "missing dep"


def test_wiki_delete_source_cleans_related_pages(tmp_path, auth_headers):
    """DELETE /api/wiki/sources/{source_id} 应删除 raw source 并清理关联页面。"""
    client, app = _client(tmp_path)
    from crew.wiki.schemas import RawSource

    app._wiki_store.save_raw(
        RawSource(id="src_del", title="待删.txt", source_type="upload", parsed_path=""),
        owner_account_id=OWNER,
    )
    res = client.post(
        "/api/wiki/pages",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"page_type": "topic", "title": "引用页面", "content": "x", "sources": ["src_del"]},
    )
    assert res.status_code == 200
    page_id = res.json()["page"]["id"]

    res = client.delete("/api/wiki/sources/src_del", headers=auth_headers)
    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is True
    assert data["deleted_source_id"] == "src_del"
    assert any(p["id"] == page_id for p in data["related_pages"])

    res = client.get("/api/wiki/sources", headers=auth_headers)
    assert not any(s["id"] == "src_del" for s in res.json()["sources"])
    res = client.get(f"/api/wiki/pages/{page_id}", headers=auth_headers)
    assert res.status_code == 404
    base = app._wiki_store._dir(OWNER, "default")
    assert "引用页面" not in (base / "Home.md").read_text(encoding="utf-8")
    assert "引用页面" not in (base / "index.md").read_text(encoding="utf-8")


def test_wiki_delete_source_not_found(tmp_path, auth_headers):
    """删除不存在的 source 应返回 404。"""
    client, _app = _client(tmp_path)
    res = client.delete("/api/wiki/sources/not_exist", headers=auth_headers)
    assert res.status_code == 404
    assert res.json()["ok"] is False


@pytest.mark.parametrize("content_format", ["text", "html"])
def test_wiki_capture_text_persists_source_url_and_publishes_page(tmp_path, auth_headers, content_format):
    """POST /api/wiki/capture：source_url 落库为 article，返回发布出的 Source 页面。"""
    client, app = _client(tmp_path)
    client.post("/api/wiki/init", headers=auth_headers)
    payload = {
        "title": "示例标签页",
        "content": "这是浏览器标签页的正文内容。",
        "source_url": "https://example.com/article",
    }
    if content_format == "html":
        payload.update(format="html", content="<main><h2 id='body'>标签页正文</h2></main>")

    res = client.post(
        "/api/wiki/capture",
        headers={**auth_headers, "Content-Type": "application/json"},
        json=payload,
    )

    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["source_id"].startswith("paste_")
    assert len(body["pages"]) == 1
    assert body["pages"][0]["page_type"] == "source"
    assert body["pages"][0]["title"] == "示例标签页"

    store = app._wiki_store
    raw = store.load_raw(body["source_id"], OWNER, "default")
    assert raw is not None
    assert raw.source_url == "https://example.com/article"
    assert raw.source_kind == "article"
    assert raw.source_platform == "web"
    assert raw.parse_status == "parsed"
    if content_format == "html":
        assert raw.adapter_name == "browser-dom"
        assert raw.web_anchors == {"body": "标签页正文"}


def test_wiki_capture_text_duplicate_skips_page(tmp_path, auth_headers):
    """相同内容重复 capture：仍 ok，但不发布重复 Source 页面。"""
    client, _app = _client(tmp_path)
    client.post("/api/wiki/init", headers=auth_headers)
    payload = {"title": "标签页", "content": "完全相同的正文内容。"}

    first = client.post(
        "/api/wiki/capture",
        headers={**auth_headers, "Content-Type": "application/json"},
        json=payload,
    )
    assert first.status_code == 200
    assert len(first.json()["pages"]) == 1

    second = client.post(
        "/api/wiki/capture",
        headers={**auth_headers, "Content-Type": "application/json"},
        json=payload,
    )
    assert second.status_code == 200
    body = second.json()
    assert body["ok"] is True
    assert body["pages"] == []
    assert body["duplicate"] is True


def test_wiki_capture_text_validates_required_fields(tmp_path, auth_headers):
    client, _app = _client(tmp_path)
    client.post("/api/wiki/init", headers=auth_headers)

    res = client.post(
        "/api/wiki/capture",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"title": "", "content": ""},
    )
    assert res.status_code == 400
    assert res.json()["ok"] is False

    res = client.post(
        "/api/wiki/capture",
        headers={**auth_headers, "Content-Type": "application/json"},
        json={"title": "x", "content": "y", "kb_id": "bad kb/id"},
    )
    assert res.status_code == 400
    assert res.json()["ok"] is False
