// lv-s3 CI on the cluster's Jenkins (namespace ci), same pattern as Corenty: one-shot build pod (ci/agent-pod.yaml), Kaniko builds
// into the in-cluster registry, deploys are digest-pinned (deploy/k8s/corenty). GitHub Actions are not used for this path.
// Job: `lv-s3-main` (Pipeline script from SCM, https://github.com/TheMertos/lv-s3.git, branch main, no credentials: public repo), started by hand.
// Stages: Checkout, Backend (lint, tsc, unit, e2e), Release script, Frontend, Image (Kaniko, only when BUILD_IMAGE), Summary.
// The image is pushed as corenty/lv-s3:<version>-<sha12> and its digest is archived in image-digest.txt (the deploy pins that digest).
// Replaces the removed GitHub Actions `Release` workflow: it built linux/amd64+arm64 on a v*.*.* tag, pushed Docker Hub tags X.Y.Z, X.Y, X, latest and created a GitHub Release.
// Ported: build from backend/Dockerfile with the same build args, tags <version>, <version>-<sha12>, latest (in-cluster registry). Not ported: Docker Hub push and GitHub Release (no credential in Jenkins), arm64.
// Deploying is NOT part of this pipeline: deploy/k8s/corenty/deploy.sh <digest> (backup, rolling restart, rollback line) is run by an operator.
pipeline {
  agent { kubernetes { yamlFile 'ci/agent-pod.yaml'; defaultContainer 'node' } }
  options {
    disableConcurrentBuilds()
    timeout(time: 60, unit: 'MINUTES')
    timestamps()
    buildDiscarder(logRotator(numToKeepStr: '20', artifactNumToKeepStr: '5'))
    skipDefaultCheckout(true)
  }
  parameters {
    booleanParam(name: 'BUILD_IMAGE', defaultValue: true, description: 'build and push the image with Kaniko after green tests')
  }
  environment {
    REG = 'registry.container-registry.svc.cluster.local:5000'
  }
  stages {
    stage('Checkout') {
      steps {
        container('jnlp') { checkout scm }
        sh 'mkdir -p "$HOME"; git config --global --add safe.directory "$WORKSPACE" || true; git log -1 --format="commit %H %an: %s" | cut -c1-160; node -v; npm -v'
      }
    }
    stage('Backend') {
      steps {
        dir('backend') {
          sh 'npm ci --no-audit --no-fund'
          sh 'npx eslint "{src,apps,libs,test}/**/*.ts"'
          sh 'npx tsc --noEmit -p tsconfig.json'
          sh 'npx jest --ci'
          sh 'npx jest --ci --config test/jest-e2e.json'
        }
      }
    }
    stage('Release script') {
      steps { sh 'node --test scripts/release.spec.mjs' }
    }
    stage('Frontend') {
      steps {
        dir('frontend') {
          sh 'npm ci --no-audit --no-fund'
          sh 'npm test'
        }
      }
    }
    stage('Image (Kaniko)') {
      when { expression { return params.BUILD_IMAGE } }
      steps {
        script {
          env.GIT_SHA = sh(returnStdout: true, script: 'git rev-parse HEAD').trim()
          env.SHA12 = env.GIT_SHA.substring(0, 12)
          env.VERSION = sh(returnStdout: true, script: "node -p \"require('./package.json').version\"").trim()
        }
        container('kaniko') {
          sh '''set -eu
            TAG="${VERSION}-${SHA12}"
            mkdir -p .ci-results
            /kaniko/executor --context="dir://$PWD" --dockerfile=backend/Dockerfile \\
              --destination="$REG/corenty/lv-s3:$TAG" \\
              --destination="$REG/corenty/lv-s3:$VERSION" --destination="$REG/corenty/lv-s3:latest" \\
              --label org.opencontainers.image.revision="$GIT_SHA" \\
              --label org.opencontainers.image.source=https://github.com/TheMertos/lv-s3 \\
              --label org.opencontainers.image.version="$VERSION" \\
              --insecure --skip-tls-verify --snapshot-mode=redo --cleanup --digest-file=.ci-results/image-digest.txt
            echo "pushed corenty/lv-s3:$TAG $(cat .ci-results/image-digest.txt)"
            printf '%s\\n' "corenty/lv-s3:$TAG" "$(cat .ci-results/image-digest.txt)" > .ci-results/image.txt'''
        }
      }
    }
  }
  post {
    always {
      archiveArtifacts artifacts: '.ci-results/**', allowEmptyArchive: true, fingerprint: false
    }
  }
}
