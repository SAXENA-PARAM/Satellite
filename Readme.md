#  Water Body Masking & Change Detection System – Setup & Run Guide

A full-stack application with:
- **Backend**: Python (Dockerized)
- **Frontend**: Vite + Node.js


---

## ⚙️ Prerequisites

Make sure you have installed:

- Docker & Docker Compose  
- Node.js (>= 16 recommended)  
- npm or yarn  

---

## 🔑 Earth Engine Key Setup

This project requires a Google Earth Engine service account key.

- Place your key inside:
backend/ee-key.json
- Make sure it is **NOT pushed to GitHub**

---

## 🐳 Running Backend (Docker)

### Step 1: Go to backend folder
```bash
cd backend
```

### Step 2: Build and start the Docker container:
```bash
docker compose up --build
```

---

## 2. Frontend Setup

The frontend is a modern web application built using Vite.

### Step 1: Open a new terminal window and navigate to the frontend directory:
```bash
cd frontend
```

### Step 2 : Install the necessary Node modules:
```bash
npm install
```

### Step 3 : Start the Vite development server:
```bash
npm run dev
```
