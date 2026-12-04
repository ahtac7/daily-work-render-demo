FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt ./
RUN python -m pip install --no-cache-dir -r requirements.txt
COPY app.py app.js schema.json style.css index.html ./
CMD ["sh", "-c", "exec python app.py --host 0.0.0.0 --port ${PORT:-10000} --db /tmp/daily-work-demo.sqlite3 --no-seed"]
