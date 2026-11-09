# The deployed broker: stock Mosquitto 2 with authentication on. The accounts
# and the ACL are written at start by entrypoint.sh from the service's
# variables, so no credential is in this image. See mosquitto.conf.
FROM eclipse-mosquitto:2

COPY mosquitto.conf /mosquitto/config/mosquitto.conf
COPY entrypoint.sh /usr/local/bin/shravaan-mosquitto
# The CR strip is for a Windows checkout: with CRLF endings the shebang reads
# `/bin/sh\r` and the container exits before printing anything.
RUN sed -i 's/\r$//' /usr/local/bin/shravaan-mosquitto /mosquitto/config/mosquitto.conf \
 && chmod 0755 /usr/local/bin/shravaan-mosquitto \
 && mkdir -p /mosquitto/data

EXPOSE 1883
ENTRYPOINT ["/usr/local/bin/shravaan-mosquitto"]
