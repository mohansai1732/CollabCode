FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
ENV PORT=2000
ENV NODE_ENV=production

# 1. Install system compilers, runtimes, security and network tools
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    ca-certificates \
    gnupg \
    build-essential \
    openjdk-21-jdk-headless \
    python3 \
    iptables \
    iproute2 \
    procps \
    util-linux \
    dumb-init \
    && rm -rf /var/lib/apt/lists/*

# Precompile <bits/stdc++.h> for fast C++23 sandbox compilation
RUN STDCXX_HDR=$(find /usr/include -path '*/bits/stdc++.h' | head -n 1) && \
    if [ -n "$STDCXX_HDR" ]; then \
      mkdir -p "${STDCXX_HDR}.gch" && \
      g++ -O0 -std=c++23 -Wall -x c++-header "$STDCXX_HDR" -o "${STDCXX_HDR}.gch/O0_cpp23_wall.gch"; \
    fi

# 2. Install Node.js 22 LTS
RUN mkdir -p /etc/apt/keyrings \
    && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
    && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list \
    && apt-get update \
    && apt-get install -y nodejs \
    && rm -rf /var/lib/apt/lists/*

# 3. Create isolated unprivileged UID pool (1001-1016) so concurrent runs cannot access each other's 0700 workspaces
RUN useradd -u 1001 -M -s /usr/sbin/nologin sandbox_user \
    && for i in $(seq 1 15); do \
      useradd -u $((1001 + i)) -M -s /usr/sbin/nologin "sandbox_u${i}"; \
    done

# 4. Set up application directory with reproducible lockfile install
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && chmod -R a+rX /app/node_modules

COPY server.js ./
COPY runners/ ./runners/
COPY entrypoint.sh ./

# Restrict sandbox control source code to root while keeping node_modules readable for user code
RUN sed -i 's/\r$//' entrypoint.sh \
    && chmod 0700 entrypoint.sh runners \
    && chmod 0600 server.js package.json package-lock.json runners/*.js

# 5. Production Healthcheck
HEALTHCHECK --interval=20s --timeout=5s --start-period=5s --retries=3 \
  CMD curl -f "http://127.0.0.1:${PORT}/health" || exit 1

EXPOSE ${PORT}

ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["dumb-init", "node", "server.js"]
