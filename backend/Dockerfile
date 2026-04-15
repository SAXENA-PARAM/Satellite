FROM python:3.11-slim

# System dependencies for rasterio, geopandas, GDAL
RUN apt-get update && apt-get install -y \
    gdal-bin \
    libgdal-dev \
    libgeos-dev \
    libproj-dev \
    libspatialindex-dev \
    gcc \
    g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Only copy the Python API — no templates needed
COPY app.py .

ENV GOOGLE_APPLICATION_CREDENTIALS=/secrets/ee-key.json

EXPOSE 5000

CMD ["python", "app.py"]