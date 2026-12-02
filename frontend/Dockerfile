FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM nginx:1.27-alpine
# Rendered to /etc/nginx/conf.d/default.conf at start (envsubst of the two variables below)
COPY nginx.conf /etc/nginx/templates/default.conf.template
# Docker's built-in DNS; Kubernetes sets its own values in infra/k8s/frontend.yaml
ENV NGINX_RESOLVER=127.0.0.11 \
    BACKEND_URL=http://backend:8000
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
