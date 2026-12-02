# Build context: repository root (needs config/campus.json)
FROM python:3.12-slim
WORKDIR /app
ENV PYTHONUNBUFFERED=1 CAMPUS_FILE=/app/config/campus.json
COPY simulator/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY config/campus.json config/campus.json
COPY simulator/simulator.py simulator/backfill.py ./
RUN useradd -r -u 10001 sim
USER sim
CMD ["python", "simulator.py"]
