#include "AiStreamClient.h"

#include <QJsonDocument>
#include <QJsonObject>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QUrl>

AiStreamClient::AiStreamClient(QObject *parent) : QObject(parent) {}

void AiStreamClient::start(const QString &model, const QString &prompt, const QString &apiKey)
{
    if (isBusy() || model.trimmed().isEmpty() || prompt.trimmed().isEmpty() || apiKey.isEmpty()) {
        emit failed(QStringLiteral("Model, prompt and API key are required."));
        return;
    }

    m_parser.reset();
    m_sawCompletion = false;
    m_sawFailure = false;
    m_cancelled = false;
    m_failure.clear();

    QNetworkRequest request(QUrl(QStringLiteral("https://api.openai.com/v1/responses")));
    request.setHeader(QNetworkRequest::ContentTypeHeader, QStringLiteral("application/json"));
    request.setRawHeader("Accept", "text/event-stream");
    request.setAttribute(QNetworkRequest::RedirectPolicyAttribute,
                         QNetworkRequest::SameOriginRedirectPolicy);
    request.setTransferTimeout(60000);
    QByteArray authorization = QByteArrayLiteral("Bearer ") + apiKey.toUtf8();
    request.setRawHeader("Authorization", authorization);
    authorization.fill('\0');

    const QJsonObject body{
        {QStringLiteral("model"), model.trimmed()},
        {QStringLiteral("input"), prompt.left(8000)},
        {QStringLiteral("stream"), true},
        {QStringLiteral("store"), false},
        {QStringLiteral("max_output_tokens"), 2048},
    };
    QNetworkReply *reply = m_network.post(request, QJsonDocument(body).toJson(QJsonDocument::Compact));
    m_reply = reply;
    connect(reply, &QIODevice::readyRead, this, &AiStreamClient::onReadyRead);
    connect(reply, &QNetworkReply::finished, this, &AiStreamClient::onFinished);
}

void AiStreamClient::cancel()
{
    if (!m_reply)
        return;
    m_cancelled = true;
    m_reply->abort();
}

void AiStreamClient::onReadyRead()
{
    if (!m_reply)
        return;
    for (const QJsonObject &event : m_parser.feed(m_reply->readAll())) {
        const QString type = event.value(QStringLiteral("type")).toString();
        if (type == QStringLiteral("response.output_text.delta")) {
            emit textDelta(event.value(QStringLiteral("delta")).toString());
        } else if (type == QStringLiteral("response.completed")) {
            m_sawCompletion = true;
        } else if (type == QStringLiteral("response.failed")
                   || type == QStringLiteral("response.incomplete")
                   || type == QStringLiteral("error")) {
            m_sawFailure = true;
            m_failure = event.value(QStringLiteral("message")).toString();
            if (m_failure.isEmpty())
                m_failure = type;
        }
    }
    if (m_parser.overflowed()) {
        m_sawFailure = true;
        m_failure = QStringLiteral("The provider event exceeded the size limit.");
        m_reply->abort();
    }
}

void AiStreamClient::onFinished()
{
    if (!m_reply)
        return;
    QNetworkReply *reply = m_reply;
    onReadyRead();
    m_reply = nullptr;
    if (m_cancelled) {
        emit failed(QStringLiteral("Cancelled."));
    } else if (m_sawFailure) {
        emit failed(m_failure);
    } else if (reply->error() != QNetworkReply::NoError) {
        emit failed(reply->errorString());
    } else if (!m_sawCompletion) {
        emit failed(QStringLiteral("Response stream ended before completion."));
    } else {
        emit completed();
    }
    reply->deleteLater();
}
