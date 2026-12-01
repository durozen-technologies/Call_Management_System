FROM postgres:18-alpine
WORKDIR /app
COPY database ./database
COPY scripts/init-db.sh ./init-db.sh
RUN sed -i 's/\r$//' ./init-db.sh && chmod +x ./init-db.sh
ENTRYPOINT ["/app/init-db.sh"]
