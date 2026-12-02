pipeline {
    agent any

    options {
        skipDefaultCheckout()
    }

    stages {
        stage('Checkout') {
            steps {
                deleteDir()
                checkout scm
            }
        }

        stage('Install dependencies') {
            steps {
                sh 'npm ci --no-audit --no-fund'
                sh 'npm --prefix server ci --no-audit --no-fund'
            }
        }

        stage('Check code') {
            steps {
                sh 'npm run lint'
                sh 'npm --prefix server run check'
            }
        }

        stage('Build frontend') {
            steps {
                sh 'npm run build'
                archiveArtifacts artifacts: 'dist/**', fingerprint: true
            }
        }
    }
}
