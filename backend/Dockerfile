# Build context: repository root (needs config/campus.json)
FROM python:3.12-slim
WORKDIR /app
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 CAMPUS_FILE=/app/config/campus.json
COPY backend/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY config/campus.json config/campus.json
COPY backend/app app
RUN useradd -r -u 10001 twin
USER twin
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s CMD python -c "import urllib.request;urllib.request.urlopen('http://localhost:8000/api/health')"
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers"]
