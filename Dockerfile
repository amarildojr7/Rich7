FROM node:20-alpine
WORKDIR /app
COPY package.json server.mjs ./
COPY public ./public
ENV NODE_ENV=production
# Defina RICH7_USER e RICH7_PASSWORD no host; PORT conforme o serviço.
EXPOSE 4173
CMD ["node", "server.mjs"]
