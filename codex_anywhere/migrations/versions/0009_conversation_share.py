"""Store one revocable read-only snapshot per conversation."""

import sqlalchemy as sa
from alembic import op

revision = "0009_conversation_share"
down_revision = "0008_reference_indexes"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "conversation_share",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column(
            "thread_id",
            sa.String(32),
            sa.ForeignKey("thread.id", ondelete="CASCADE"),
            nullable=False,
            unique=True,
        ),
        sa.Column("title", sa.String(120), nullable=False),
        sa.Column("messages", sa.JSON, nullable=False),
        sa.Column("created_at", sa.Float, nullable=False),
        sa.Column("expires_at", sa.Float, nullable=False),
    )


def downgrade():
    op.drop_table("conversation_share")
