# Mock company query API for local development and demos only.
FROM node:22-bookworm-slim
WORKDIR /app
COPY schema.sql server.mjs ./
USER node
ENV PORT=9200 HOST=0.0.0.0
EXPOSE 9200
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:9200/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "--disable-warning=ExperimentalWarning", "server.mjs"]
