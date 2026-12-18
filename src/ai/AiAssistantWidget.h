#pragma once

#include "AiStreamClient.h"

#include <QWidget>

class SecretStore;
class QLabel;
class QLineEdit;
class QPlainTextEdit;
class QPushButton;

class AiAssistantWidget final : public QWidget
{
    Q_OBJECT
public:
    explicit AiAssistantWidget(SecretStore *secrets, QWidget *parent = nullptr);
    void setTarget(const QString &sessionId, const QString &label);

private:
    void saveKey();
    void ask();
    void appendText(const QString &text);
    void setBusy(bool busy);

    SecretStore *m_secrets;
    AiStreamClient m_client;
    QLabel *m_target = nullptr;
    QLineEdit *m_model = nullptr;
    QPlainTextEdit *m_output = nullptr;
    QPlainTextEdit *m_prompt = nullptr;
    QPushButton *m_ask = nullptr;
    QPushButton *m_stop = nullptr;
    QString m_sessionId;
    QString m_requestSessionId;
};
