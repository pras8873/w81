"""
Drop-in login guard for a project server (FastAPI). Copy into each project.

    pip install fastapi uvicorn "pyjwt[crypto]"

Environment variables
    PROJECT_ID        e.g. "metallurgy"  (must match the id in auth worker's PROJECTS)
    PROJECT_ORIGIN    e.g. "https://metallurgy.prashu.dev"  (this server's public origin)
    SESSION_SECRET    long random string, e.g. python -c "import secrets;print(secrets.token_urlsafe(48))"
    AUTH_JWKS_URL     default https://auth.prashu.dev/.well-known/jwks.json
    AUTH_ISSUER       default https://auth.prashu.dev
    LOGIN_URL         default https://prashu.dev/#projects

Usage
    from guard_fastapi import router, require_user
    app.include_router(router)                     # adds /auth/callback and /auth/logout

    @app.post("/api/chat")
    async def chat(body: Chat, user=Depends(require_user)):
        # user["sub"] is the stable Google ID: key your database, quotas and logs on it.
        ...

Protect EVERY route that serves the app or calls an AI API (including websockets
and static files). Use a router-level dependency, or put the whole app behind it:
    app = FastAPI(dependencies=[Depends(require_user)])  # then exempt /auth/* routes
"""
import os
import time
from threading import Lock

import jwt  # PyJWT
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import RedirectResponse

PROJECT_ID = os.environ["PROJECT_ID"]
PROJECT_ORIGIN = os.environ["PROJECT_ORIGIN"].rstrip("/")
SESSION_SECRET = os.environ["SESSION_SECRET"]
JWKS_URL = os.getenv("AUTH_JWKS_URL", "https://auth.prashu.dev/.well-known/jwks.json")
ISSUER = os.getenv("AUTH_ISSUER", "https://auth.prashu.dev")
LOGIN_URL = os.getenv("LOGIN_URL", "https://prashu.dev/#projects")

COOKIE = "__Host-app_session"
SESSION_SECONDS = 2 * 3600

assert len(SESSION_SECRET) >= 32, "SESSION_SECRET must be at least 32 characters"

_jwks = jwt.PyJWKClient(JWKS_URL, cache_keys=True, lifespan=300)

# Single-use tickets. In-memory is fine for ONE server process; with several
# workers/instances use Redis: SET ticket:<jti> 1 NX EX 90
_seen: dict[str, float] = {}
_lock = Lock()


def _first_use(jti: str, exp: float) -> bool:
    now = time.time()
    with _lock:
        for k in [k for k, v in _seen.items() if v < now]:
            del _seen[k]
        if jti in _seen:
            return False
        _seen[jti] = exp + 30
        return True


router = APIRouter()


@router.get("/auth/callback")
async def callback(ticket: str = ""):
    """The auth worker sends the browser here with a signed, 60-second ticket."""
    try:
        key = _jwks.get_signing_key_from_jwt(ticket).key
        c = jwt.decode(
            ticket,
            key,
            algorithms=["ES256"],  # never accept anything else
            audience=PROJECT_ORIGIN,  # ticket must have been minted for THIS server
            issuer=ISSUER,
            options={"require": ["exp", "iat", "aud", "iss", "jti", "sub"]},
            leeway=5,
        )
        if c.get("use") != "ticket" or c.get("project") != PROJECT_ID:
            raise jwt.InvalidTokenError("wrong ticket")
        if not _first_use(c["jti"], c["exp"]):
            raise jwt.InvalidTokenError("replayed ticket")
    except Exception:
        return RedirectResponse(LOGIN_URL, status_code=303)

    # Our own session. Keep it minimal; look the rest up in your database by sub.
    session = jwt.encode(
        {
            "sub": c["sub"],
            "email": c["email"],
            "name": c.get("name", ""),
            "project": PROJECT_ID,
            "iat": int(time.time()),
            "exp": int(time.time()) + SESSION_SECONDS,
        },
        SESSION_SECRET,
        algorithm="HS256",
    )
    resp = RedirectResponse("/", status_code=303)  # clean URL: ticket leaves the address bar
    resp.set_cookie(COOKIE, session, max_age=SESSION_SECONDS, httponly=True, secure=True, samesite="lax", path="/")
    resp.headers["Cache-Control"] = "no-store"
    resp.headers["Referrer-Policy"] = "no-referrer"
    # TODO: upsert the user here, e.g. db.upsert_user(sub=c["sub"], email=c["email"], name=c.get("name"))
    return resp


@router.get("/auth/logout")
async def logout():
    resp = RedirectResponse(LOGIN_URL, status_code=303)
    resp.delete_cookie(COOKIE, path="/")
    return resp


def require_user(request: Request) -> dict:
    """Dependency: returns the signed-in user or blocks the request."""
    token = request.cookies.get(COOKIE)
    try:
        if not token:
            raise jwt.InvalidTokenError("no cookie")
        return jwt.decode(token, SESSION_SECRET, algorithms=["HS256"], options={"require": ["exp", "sub"]})
    except jwt.InvalidTokenError:
        # Browsers navigating get sent to the portfolio; API clients get a plain 401.
        if "text/html" in request.headers.get("accept", ""):
            raise HTTPException(status_code=303, headers={"Location": LOGIN_URL})
        raise HTTPException(status_code=401, detail="Sign in at the portfolio first.")
