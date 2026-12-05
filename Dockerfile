FROM debian:trixie-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    gnupg \
    openssl \
    openssh-client \
    python3 \
    rtl-433 \
    librtlsdr0 \
    libusb-1.0-0 \
    && curl -fsSL https://www.kismetwireless.net/repos/kismet-release.gpg.key \
       | gpg --dearmor -o /usr/share/keyrings/kismet-archive-keyring.gpg \
    && echo "deb [signed-by=/usr/share/keyrings/kismet-archive-keyring.gpg] https://www.kismetwireless.net/repos/apt/release/trixie trixie main" \
       > /etc/apt/sources.list.d/kismet.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
       kismet-core \
       kismet-capture-rtl433-v2 \
       kismet-capture-linux-wifi \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY panel/ /app/kismet-panel/
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh /app/kismet-panel/server.py

VOLUME ["/data/config", "/data/ssl", "/data/logs"]

EXPOSE 8443 2501

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
