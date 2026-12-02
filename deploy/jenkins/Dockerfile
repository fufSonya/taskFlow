FROM node:24-bookworm-slim AS node_runtime

FROM jenkins/jenkins:lts-jdk21

USER root
COPY --from=node_runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node_runtime /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
USER jenkins

RUN jenkins-plugin-cli --plugins workflow-aggregator git
