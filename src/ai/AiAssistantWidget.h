#pragma once

#include "AiStreamClient.h"

#include <QWidget>
#include <functional>

class SecretStore;
class QLabel;
class QLineEdit;
class QPlainTextEdit;
class QPushButton;
class QCheckBox;

class AiAssistantWidget final : public QWidget
{
    Q_OBJECT
public:
    explicit AiAssistantWidget(SecretStore *secrets, QWidget *parent = nullptr);
    void setTarget(const QString &sessionId, const QString &label);
    void setEditorContext(std::function<QString()> selection,
                          std::function<void(const QString &)> insert);

private:
    void saveKey();
    void ask(bool completion = false);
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
    QPushButton *m_complete = nullptr;
    QPushButton *m_insert = nullptr;
    QCheckBox *m_includeContext = nullptr;
    std::function<QString()> m_selectionProvider;
    std::function<void(const QString &)> m_insertHandler;
    QString m_latestResponse;
    QString m_targetLabel;
    QString m_sessionId;
    QString m_requestSessionId;
};
