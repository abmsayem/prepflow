"""Async database engine and session management.
SQLite for development/tests; PostgreSQL in production via DATABASE_URL."""

from __future__ import annotations

from collections.abc import AsyncIterator

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from .config import get_settings
from .models import Base


def make_engine(database_url: str):
    return create_async_engine(database_url, echo=False)


def make_sessionmaker(engine) -> async_sessionmaker[AsyncSession]:
    return async_sessionmaker(engine, expire_on_commit=False)


async def init_db(engine) -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        # Stripe → Whop conversion for databases created before the
        # switch (idempotent; no-op on fresh/converted schemas)
        from .migrations import migrate_database

        await migrate_database(conn)


class Database:
    """Bundles engine + session factory + lifecycle."""

    def __init__(self, database_url: str | None = None):
        self.url = database_url or get_settings().database_url
        self.engine = make_engine(self.url)
        self.sessions = make_sessionmaker(self.engine)

    async def create_all(self) -> None:
        await init_db(self.engine)

    def session(self) -> AsyncSession:
        return self.sessions()

    async def dispose(self) -> None:
        await self.engine.dispose()


async def session_scope(db: Database) -> AsyncIterator[AsyncSession]:
    """Context-managed session with commit/rollback."""
    async with db.session() as session:
        try:
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise
