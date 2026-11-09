FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .

EXPOSE 8000
# `::` rather than 0.0.0.0: on Linux it accepts IPv4 as well, and a platform's
# private network may be IPv6 only (Railway's is) — bound to 0.0.0.0, the
# companion could not reach this service by its internal name. PORT is the
# platform's to set; compose leaves it unset and gets 8000.
CMD ["sh", "-c", "alembic upgrade head && exec uvicorn app.main:app --host :: --port ${PORT:-8000}"]
