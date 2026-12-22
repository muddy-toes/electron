# Build stage - compile native dependencies
FROM node:24-alpine AS builder

RUN apk add --no-cache python3 make g++

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

# Production stage
FROM node:24-alpine

WORKDIR /app

# Copy built node_modules from builder
COPY --from=builder /app/node_modules ./node_modules

# Copy application code (includes .git for version detection)
COPY . .

# Create directory for persistent data
RUN mkdir -p /app/data

ENV NODE_ENV=production
ENV PORT=5000
# The database lives in the volume every deploy config mounts at /app/data; written
# beside the code, it was lost on every deploy
ENV DB_PATH=/app/data/electron-state.sqlite3

EXPOSE 5000

CMD ["node", "index.js"]
