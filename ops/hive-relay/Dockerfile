FROM scsibug/nostr-rs-relay:0.10.0@sha256:48d54c2d2781577cf3ed2951112f0953dc2c5e7c9d2ea20c64e8c0fa37d16e4d
COPY --chmod=0444 config.toml /etc/hive-relay.toml
# Fly mounts a fresh volume owned by root. Only initialize the database
# directory as root, then drop privileges before opening the listener.
USER root
CMD ["sh", "-ec", "install -d -o appuser -g appuser /data/db && exec setpriv --reuid=appuser --regid=appuser --init-groups --no-new-privs ./nostr-rs-relay --config /etc/hive-relay.toml --db /data/db"]
