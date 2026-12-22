# Build stage
FROM node:22.24.0-alpine3.24 AS builder

# Install OpenSSL for Prisma compatibility
RUN apk add --no-cache openssl

WORKDIR /app

# Copy package files
COPY package*.json ./
COPY prisma ./prisma/

# Install dependencies
RUN npm ci --only=production

# Generate Prisma client
RUN npx prisma generate

# Production stage
FROM node:22.24.0-alpine3.24

# Install OpenSSL for Prisma compatibility
RUN apk add --no-cache openssl

WORKDIR /app

# Copy built node_modules and Prisma
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/prisma ./prisma

# Copy source code
COPY src ./src
COPY package*.json ./

# Create non-root user
RUN addgroup -g 1001 -S nodejs && \
  adduser -S nodejs -u 1001

USER nodejs

# OPS-009: Limit Node heap to 400MB (Cloud Run gives 512Mi, leave room for OS)
ENV NODE_OPTIONS="--max-old-space-size=400"

# Bucket plays into hours/weekdays in Polish time (predictionService uses Date#getHours).
# Node ships full ICU, so no tzdata package is needed.
ENV TZ=Europe/Warsaw

# Expose port
EXPOSE 5000

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:5000/health || exit 1

# Start server
CMD ["node", "src/server.js"]
