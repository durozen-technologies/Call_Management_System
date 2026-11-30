FROM postgres:18-alpine
WORKDIR /app
COPY database ./database
COPY scripts/init-db.sh ./init-db.sh
RUN chmod +x ./init-db.sh
ENTRYPOINT ["/app/init-db.sh"]
