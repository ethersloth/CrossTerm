#pragma once

#include "SseParser.h"

#include <QObject>
#include <QNetworkAccessManager>
#include <QPointer>

class QNetworkReply;

// The provider boundary owns HTTPS and never exposes the API key to a web renderer.
class AiStreamClient final : public QObject
{
    Q_OBJECT
public:
    explicit AiStreamClient(QObject *parent = nullptr);
    bool isBusy() const { return !m_reply.isNull(); }
    void start(const QString &model, const QString &prompt, const QString &apiKey);
    void cancel();

signals:
    void textDelta(const QString &text);
    void completed();
    void failed(const QString &message);

private:
    void onReadyRead();
    void onFinished();

    QNetworkAccessManager m_network;
    QPointer<QNetworkReply> m_reply;
    SseParser m_parser;
    bool m_sawCompletion = false;
    bool m_sawFailure = false;
    bool m_cancelled = false;
    QString m_failure;
};
